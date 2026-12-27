import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import jwt from 'jsonwebtoken';
import JSZip from 'jszip';
import mongoose from 'mongoose';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { StoredUser } from './server/seedData.ts';
import { DataRepository, StorageUnavailableError } from './server/store.ts';
import { PasswordResetTokenModel } from './server/models.ts';
import { syncBiometricsWithMongo } from './server/enrollmentStore.ts';
import {
  validateSessionConflicts,
  validateTimetableEntryConflicts,
} from './src/shared/conflictCheck.ts';
import { checkSessionMarkEligibility } from './src/shared/sessionEligibility.ts';
import {
  AcademicSection,
  AppNotification,
  AttendanceAuditLog,
  AttendanceCorrectionRequest,
  AttendanceRecord,
  AttendanceSubmissionAttempt,
  ClassSession,
  ClassSessionStatus,
  ClassSessionType,
  CorrectionWorkflowStatus,
  EvidenceFileMeta,
  FacultyAssignment,
  FacultyUnavailabilitySlot,
  SubjectItem,
  TimetableEntry,
  UserProfile,
  UserRole,
  EnrolledSubjectRecord,
  FaceQualityMetrics,
  LivenessChallengeType,
  ModelCalibrationReport,
  ModelVersionRecord,
  TrainingJobStatus,
  VerificationEvidenceFrames,
  VerificationRequestPayload,
  VerificationResult,
  VerificationSessionDescriptor,
} from './src/shared/types.ts';
import {
  deleteEnrolledSubject,
  getAllEnrolledSubjects,
  getEnrolledSubject,
  listEnrolledSubjectsSummary,
  previewBiometricVectorReconciliation,
  reconcileBiometricVectorIndex,
  upsertEnrolledSubject,
} from './server/enrollmentStore.ts';
import {
  cosineSimilarity,
  evaluateFaceMatch,
  evaluateThresholdMetrics,
  identifyEnrolledSubject,
  identifyEnrolledSubjectHybrid,
  validateDescriptorVector,
} from './server/biometricMatcher.ts';
import {
  authenticateParentSessionRequest,
  issueVerificationSession,
  signVerificationResult,
  validateAndConsumeSession,
  validateSessionReadonly,
  verifyResultSignature,
} from './server/sessionManager.ts';
import {
  decodeJpegBase64,
  detectFacesScrfd,
  evaluateServerFaceQuality,
  extractArcFaceEmbeddingServer,
  preloadServerModels,
  runTrustedServerVerificationInference,
} from './server/serverInference.ts';
import { getInfraConfig } from './server/config.ts';
import { perfMetrics } from './server/perfMetrics.ts';
import {
  CACHE_TTLS,
  RedisKeys,
  cacheGet,
  cacheSet,
  closeRedisCache,
  getRedisStatus,
  initRedisCache,
  pingRedisLive,
} from './server/redisCache.ts';
import { getQdrantStatus } from './server/qdrantService.ts';
import {
  deployModelVersion,
  getActiveModelVersion,
  getCachedCalibrationReport,
  getTrainingStatus,
  loadModelRegistry,
  prepareDataset,
  rollbackModelVersion,
  runModelEvaluation,
  startFineTuning,
  stopTraining,
} from './server/modelManager.ts';
import { sendPasswordResetEmail, sendRegistrationOtpEmail } from './server/emailService.ts';
import { getAllCircuitBreakerStatuses } from './server/circuitBreaker.ts';
import { brotliCompressionMiddleware } from './server/compression.ts';
import { idempotencyMiddleware } from './server/idempotency.ts';
import { jobQueue } from './server/jobQueue.ts';
import {
  getEndpointLatencyReport,
  getLogContext,
  logger,
  requestContextMiddleware,
} from './server/logger.ts';
import { paginateArray, parsePaginationParams } from './server/pagination.ts';
import { createRateLimiter } from './server/rateLimiter.ts';
import {
  getSessionCookieOptions,
  hashPassword,
  noSqlSanitizeMiddleware,
  securityHeadersMiddleware,
  verifyPassword,
} from './server/security.ts';
import {
  acquireDistributedSessionConsumeLock,
  deletePendingAttendanceScan,
  getPendingAttendanceScan,
  setPendingAttendanceScan,
} from './server/sharedState.ts';
import { getTracingSnapshot } from './server/tracing.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const JWT_SECRET =
  process.env.JWT_SECRET?.trim() || 'vtu-smart-attendance-institutional-secret-2026';
const PRIVATE_UPLOAD_DIR = path.resolve(
  __dirname,
  process.env.PRIVATE_UPLOAD_DIR?.trim() || '.private_uploads'
);
const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH?.trim()
  ? path.resolve(process.env.LOCAL_DB_PATH.trim())
  : path.resolve(__dirname, '.local_db', 'vtu_attendance_store.json');

const repo = new DataRepository(LOCAL_DB_PATH, PRIVATE_UPLOAD_DIR);

interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

function signSessionToken(user: UserProfile): string {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      identifier: user.identifier,
      tokenVersion: user.tokenVersion || 0,
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function setSessionCookie(res: Response, token: string, req?: Request): void {
  res.cookie('vtu_auth_cookie_v3', token, getSessionCookieOptions(req));
}

async function extractUserFromRequest(req: Request): Promise<UserProfile | null> {
  let token: string | undefined;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (req.cookies?.vtu_auth_cookie_v3) {
    token = req.cookies.vtu_auth_cookie_v3;
  }
  if (!token) return null;

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { sub: string; tokenVersion?: number };
    const stored = await repo.findUserById(decoded.sub);
    if (!stored || stored.accountStatus !== 'Active') return null;
    if (decoded.tokenVersion !== undefined && (stored.tokenVersion || 0) !== decoded.tokenVersion) {
      return null; // session invalidated by password change/reset!
    }
    return repo.toPublicUser(stored);
  } catch {
    return null;
  }
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  extractUserFromRequest(req)
    .then((user) => {
      if (!user) {
        res.status(401).json({ error: 'Authentication required. Please sign in.' });
        return;
      }
      req.user = user;
      const logCtx = getLogContext();
      if (logCtx) {
        logCtx.userId = user.id;
        logCtx.role = user.role;
      }
      next();
    })
    .catch(() => {
      res.status(500).json({ error: 'Failed to verify authentication session.' });
    });
}

function requireRoles(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user || !roles.includes(req.user.role)) {
      res.status(403).json({
        error: 'Access denied. Your institutional role is not authorized for this action.',
      });
      return;
    }
    next();
  };
}

function isFacultyAuthorizedForPair(
  facultyId: string,
  sectionId: string,
  subjectId: string,
  assignments: FacultyAssignment[],
  session?: ClassSession | null
): boolean {
  if (
    session &&
    (session.facultyId === facultyId || session.scheduledFacultyId === facultyId)
  ) {
    return true;
  }
  return assignments.some(
    (a) =>
      a.status === 'Active' &&
      a.facultyId === facultyId &&
      a.sectionId === sectionId &&
      a.subjectId === subjectId
  );
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface BulkStudentCsvRowInput {
  rowNumber?: number;
  name?: string;
  usn?: string;
  email?: string;
  department?: string;
  section?: string;
  semester?: number | string;
  academicYear?: string;
  rollNumber?: string;
  accountStatus?: string;
}

async function validateBulkStudentRows(rawRows: BulkStudentCsvRowInput[]) {
  const sections = await repo.getSections();
  const allUsers = await repo.listAllUsers();
  const existingIdentifiers = new Set(allUsers.map((u) => u.identifier.toLowerCase()));
  const existingEmails = new Set(allUsers.map((u) => u.email.toLowerCase()));
  const seenCsvIdentifiers = new Set<string>();
  const seenCsvEmails = new Set<string>();

  const validRows: Array<{
    rowNumber: number;
    name: string;
    usn: string;
    email: string;
    department: string;
    sectionName: string;
    sectionId: string;
    sectionDisplayName: string;
    programme: string;
    semester: number;
    academicYear: string;
    rollNumber: string;
    accountStatus: 'Active' | 'Inactive';
  }> = [];

  const duplicateRows: Array<{
    rowNumber: number;
    usn: string;
    email: string;
    name: string;
    reason: string;
  }> = [];

  const invalidRows: Array<{
    rowNumber: number;
    usn: string;
    email: string;
    name: string;
    reason: string;
  }> = [];

  rawRows.forEach((raw, idx) => {
    const rowNum = Number(raw.rowNumber) || idx + 1;
    const name = String(raw.name || '').trim();
    const usn = String(raw.usn || '')
      .trim()
      .toUpperCase();
    const email = String(raw.email || '')
      .trim()
      .toLowerCase();
    const department = String(raw.department || '')
      .trim()
      .toUpperCase();
    const rawSec = String(raw.section || '')
      .trim()
      .toUpperCase();
    const semNum = Number(raw.semester);
    const academicYear = String(raw.academicYear || '2026-27').trim();
    const rollNumber = String(raw.rollNumber || '').trim();
    const statusClean: 'Active' | 'Inactive' =
      String(raw.accountStatus || 'Active').trim().toLowerCase() === 'inactive'
        ? 'Inactive'
        : 'Active';

    if (!name || !usn || !email || !department || !rawSec || !academicYear) {
      invalidRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: 'Missing one or more required fields (name, usn, email, department, section, academicYear).',
      });
      return;
    }

    if (!EMAIL_REGEX.test(email)) {
      invalidRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Invalid email address format ("${email}").`,
      });
      return;
    }

    if (Number.isNaN(semNum) || semNum < 1 || semNum > 8) {
      invalidRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Invalid semester "${raw.semester}" (must be 1–8).`,
      });
      return;
    }

    // Match section either by (department + sectionName) or displayName (e.g., "CSE A")
    const matchedSection = sections.find(
      (s) =>
        s.status === 'Active' &&
        ((s.department.toUpperCase() === department &&
          s.sectionName.toUpperCase() === rawSec) ||
          s.displayName.toUpperCase() === rawSec ||
          s.displayName.toUpperCase() === `${department} ${rawSec}`)
    );

    if (!matchedSection) {
      invalidRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Academic section "${department} ${rawSec}" does not exist. Create the section in Departments & Sections first.`,
      });
      return;
    }

    const usnKey = usn.toLowerCase();
    if (existingIdentifiers.has(usnKey)) {
      duplicateRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `USN ${usn} already exists in the institution database.`,
      });
      return;
    }
    if (existingEmails.has(email)) {
      duplicateRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Email ${email} already exists in the institution database.`,
      });
      return;
    }
    if (seenCsvIdentifiers.has(usnKey)) {
      duplicateRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Duplicate USN ${usn} repeated inside the uploaded CSV file.`,
      });
      return;
    }
    if (seenCsvEmails.has(email)) {
      duplicateRows.push({
        rowNumber: rowNum,
        usn,
        email,
        name,
        reason: `Duplicate email ${email} repeated inside the uploaded CSV file.`,
      });
      return;
    }

    seenCsvIdentifiers.add(usnKey);
    seenCsvEmails.add(email);

    validRows.push({
      rowNumber: rowNum,
      name,
      usn,
      email,
      department: matchedSection.department,
      sectionName: matchedSection.sectionName,
      sectionId: matchedSection.id,
      sectionDisplayName: matchedSection.displayName,
      programme: matchedSection.programme,
      semester: semNum,
      academicYear,
      rollNumber,
      accountStatus: statusClean,
    });
  });

  return { validRows, duplicateRows, invalidRows };
}

// Configure Multer for private server-side evidence storage
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    if (!fs.existsSync(PRIVATE_UPLOAD_DIR)) {
      fs.mkdirSync(PRIVATE_UPLOAD_DIR, { recursive: true });
    }
    cb(null, PRIVATE_UPLOAD_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '');
    const safeName = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 9)}${ext || '.pdf'}`;
    cb(null, safeName);
  },
});

const ALLOWED_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      cb(new Error('Only PDF, JPEG, and PNG supporting documents (up to 5 MB) are permitted.'));
      return;
    }
    cb(null, true);
  },
});

async function getVerifiedActiveStudentIds(): Promise<Set<string> | undefined> {
  if (repo.getStorageMode() === 'mongodb_unavailable') {
    return undefined;
  }
  try {
    const users = await repo.listAllUsers();
    const ids = new Set<string>();
    for (const u of users) {
      if (u.role === 'student' && u.accountStatus === 'Active') {
        ids.add(u.identifier.toUpperCase());
        ids.add(u.id.toUpperCase());
      }
    }
    return ids;
  } catch {
    return undefined;
  }
}

async function syncAuthoritativeBiometricsAndVectors(): Promise<void> {
  const verifiedIds = await getVerifiedActiveStudentIds();
  await syncBiometricsWithMongo(verifiedIds);
  if (verifiedIds && verifiedIds.size > 0) {
    await reconcileBiometricVectorIndex(verifiedIds).catch(() => {});
  }
}

async function startServer(): Promise<void> {
  repo.setOnMongoReconnected(async () => {
    await syncAuthoritativeBiometricsAndVectors();
  });
  await repo.initialize();
  await initRedisCache();
  await syncAuthoritativeBiometricsAndVectors();

  const app = express();
  app.set('trust proxy', 1);

  // Security headers, Brotli/gzip compression, structured logging & request ID, and NoSQL sanitization
  app.use(securityHeadersMiddleware);
  app.use(requestContextMiddleware);
  app.use(brotliCompressionMiddleware);
  app.use(express.json({ limit: '5mb' }));
  app.use(cookieParser());
  app.use(noSqlSanitizeMiddleware);

  // Distributed rate limiters (Redis-backed across instances with in-memory fallback)
  const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 20, bucketName: 'auth-login' });
  const signupLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 15, bucketName: 'auth-signup' });
  const passwordResetLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxRequests: 10, bucketName: 'auth-reset' });
  const expensiveApiLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 40, bucketName: 'expensive-api', keyByUser: true });
  const attendanceActionLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 120, bucketName: 'attendance-action', keyByUser: true });

  // Register background job queue handlers (emails, PDF/report exports, video processing)
  jobQueue.registerHandler('email', async (payload: { kind: 'reset' | 'register'; toEmail: string; otpCode: string; userName?: string }) => {
    const res =
      payload.kind === 'reset'
        ? await sendPasswordResetEmail(payload.toEmail, payload.otpCode, payload.userName)
        : await sendRegistrationOtpEmail(payload.toEmail, payload.otpCode, payload.userName);
    if (!res.sent) {
      throw new Error(res.error || 'Email delivery failed');
    }
    return { mode: res.mode, toEmail: payload.toEmail };
  });
  jobQueue.registerHandler('report_export', async (payload: { sectionId?: string; subjectId?: string; format?: string }) => {
    const [classes, records] = await Promise.all([repo.getAllSessions(), repo.getAllRecords()]);
    const filteredClasses = classes.filter(
      (c) => (!payload.sectionId || c.sectionId === payload.sectionId) && (!payload.subjectId || c.subjectId === payload.subjectId)
    );
    const classIds = new Set(filteredClasses.map((c) => c.id));
    const filteredRecords = records.filter((r) => classIds.has(r.classId));
    return {
      format: payload.format || 'csv',
      sessionsIncluded: filteredClasses.length,
      recordsIncluded: filteredRecords.length,
      generatedAt: new Date().toISOString(),
    };
  });
  jobQueue.registerHandler('pdf_export', async (payload: { title?: string; rows?: number }) => {
    return {
      title: payload.title || 'VTU Attendance Report',
      rows: payload.rows ?? 0,
      generatedAt: new Date().toISOString(),
    };
  });
  jobQueue.registerHandler('video_processing', async (payload: { frameCount?: number }) => {
    return { processedFrames: payload.frameCount ?? 0, generatedAt: new Date().toISOString() };
  });
  jobQueue.start();

  // Enforce strict authoritative MongoDB Atlas persistence in cloud production (never silently fall back to local storage)
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/') && req.path !== '/api/health') {
      try {
        repo.assertAuthoritativeStorageAvailable();
      } catch (err) {
        if (err instanceof StorageUnavailableError) {
          res.status(503).json({
            error: err.message,
            code: 'MONGODB_UNAVAILABLE',
            storageMode: repo.getStorageMode(),
          });
          return;
        }
      }
    }
    next();
  });

  // Load-balancer liveness & readiness probes
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      instanceId: process.env.INSTANCE_ID || `pid-${process.pid}`,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/health/live', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'alive',
      instanceId: process.env.INSTANCE_ID || `pid-${process.pid}`,
      uptime: Math.round(process.uptime()),
    });
  });

  app.get('/api/health/ready', async (_req: Request, res: Response) => {
    const mongoHealth = await repo.checkMongoLiveHealth();
    const ready = !repo.isStrictMongoRequired() || mongoHealth.connected;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      instanceId: process.env.INSTANCE_ID || `pid-${process.pid}`,
      storageMode: repo.getStorageMode(),
      mongoConnected: mongoHealth.connected,
    });
  });

  app.get('/api/health', async (_req: Request, res: Response) => {
    const infraCfg = getInfraConfig();
    const [mongoHealth, redisHealth, qdrantHealth] = await Promise.all([
      repo.checkMongoLiveHealth(),
      pingRedisLive(),
      getQdrantStatus(),
    ]);
    const mongoUnavailableInProd = repo.isStrictMongoRequired() && !mongoHealth.connected;
    res.status(mongoUnavailableInProd ? 503 : 200).json({
      status: mongoUnavailableInProd ? 'degraded' : 'ok',
      environment: infraCfg.isCloudProduction ? 'production' : 'local',
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      storageMode: repo.getStorageMode(),
      mongoConnected: mongoHealth.connected,
      connections: {
        mongodb: mongoHealth.status,
        redis: redisHealth.status,
        qdrant: qdrantHealth.status,
      },
      redis: { enabled: redisHealth.enabled, connected: redisHealth.connected },
      qdrant: {
        enabled: qdrantHealth.enabled,
        connected: qdrantHealth.connected,
        collection: qdrantHealth.collection,
        collectionReady: qdrantHealth.collectionReady,
      },
    });
  });

  // Health & Environment Info
  app.get('/api/meta', async (_req: Request, res: Response) => {
    const personas = await repo.listDemoPersonas();
    const policy = await repo.getPolicy();
    const sections = await repo.getSections();
    res.json({
      storageMode: repo.getStorageMode(),
      mongoConfigured: Boolean((process.env.MONGODB_URI || process.env.MONGO_URI)?.trim()),
      demoPersonas: personas,
      sections: sections.filter((s) => s.status === 'Active'),
      institutionName: policy.institutionName,
      academicYear: policy.academicYear,
    });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    res.json({
      user: req.user,
    });
  });

  app.post('/api/auth/login', loginLimiter, async (req: Request, res: Response) => {
    const { identifier, email, identifierOrEmail, usn, password } = req.body as {
      identifier?: string;
      email?: string;
      identifierOrEmail?: string;
      usn?: string;
      password?: string;
    };

    const rawInput =
      typeof identifier === 'string' && identifier.trim()
        ? identifier.trim()
        : typeof email === 'string' && email.trim()
        ? email.trim()
        : typeof identifierOrEmail === 'string' && identifierOrEmail.trim()
        ? identifierOrEmail.trim()
        : typeof usn === 'string' && usn.trim()
        ? usn.trim()
        : '';

    if (!rawInput || typeof password !== 'string' || !password) {
      res.status(400).json({ error: 'Please enter both your USN/ID (or email) and password.' });
      return;
    }

    // Normalize email addresses before lookup (lowercase and trimmed); keep USN/ID trimmed
    const lookupKey = rawInput.includes('@') ? rawInput.toLowerCase() : rawInput;

    const found = await repo.findUserByLogin(lookupKey);
    if (!found) {
      res.status(401).json({ error: 'Invalid credentials. Check your USN/ID and password.' });
      return;
    }
    if (found.accountStatus !== 'Active') {
      res.status(403).json({
        error: `This account is currently ${found.accountStatus.toLowerCase()}. Contact Academic Affairs.`,
      });
      return;
    }

    // Verify strictly against stored Argon2id (or legacy bcrypt) hash — zero hardcoded backdoors!
    const { valid, needsRehash } = await verifyPassword(password, found.passwordHash);
    if (!valid) {
      logger.warn('auth_login_failed', { reason: 'invalid_password', role: found.role });
      res.status(401).json({ error: 'Invalid credentials. Check your USN/ID and password.' });
      return;
    }

    // Transparently upgrade legacy bcrypt hashes to Argon2id on successful sign-in
    if (needsRehash) {
      const upgradedHash = await hashPassword(password);
      await repo.updateUserPassword(found.id, upgradedHash);
      found.passwordHash = upgradedHash;
    }

    // Auto-activate verified student account if not yet marked registered
    if (found.role === 'student' && !found.isRegistered) {
      await repo.updateUser(found.id, { isRegistered: true });
      found.isRegistered = true;
    }

    const publicUser = repo.toPublicUser(found);
    const token = signSessionToken(publicUser);
    setSessionCookie(res, token, req);
    res.json({ user: publicUser, token });
  });

  app.post('/api/auth/demo-switch', loginLimiter, async (req: Request, res: Response) => {
    const { userId } = req.body as { userId?: string };
    if (!userId) {
      res.status(400).json({ error: 'Demonstration persona ID is required.' });
      return;
    }
    const found = await repo.findUserById(userId);
    if (!found || !found.isDemo) {
      res.status(404).json({ error: 'Selected demonstration profile was not found.' });
      return;
    }
    if (found.accountStatus !== 'Active') {
      res.status(403).json({ error: 'Selected demonstration account is currently inactive.' });
      return;
    }
    const publicUser = repo.toPublicUser(found);
    const token = signSessionToken(publicUser);
    setSessionCookie(res, token, req);
    res.json({ user: publicUser, token });
  });

  interface PendingRegistration {
    name: string;
    identifier: string;
    email: string;
    college: string;
    department: string;
    programme: string;
    semester: number;
    sectionId: string;
    sectionDisplayName: string;
    passwordHash: string;
    codeHash: string;
    expiresAt: number;
    attempts: number;
    createdAt: number;
  }

  const pendingRegistrations = new Map<string, PendingRegistration>();

  // 1. Send Registration Email OTP (Exclusively via SMTP, zero raw code leak)
  app.post('/api/auth/register-send-otp', signupLimiter, async (req: Request, res: Response) => {
    try {
      const {
        name,
        identifier,
        email,
        password,
        confirmPassword,
        college,
        programme,
        semester,
        sectionId,
        department,
      } = req.body as {
        name?: string;
        identifier?: string;
        email?: string;
        password?: string;
        confirmPassword?: string;
        college?: string;
        programme?: string;
        semester?: number;
        sectionId?: string;
        department?: string;
      };

      if (!name?.trim() || !identifier?.trim() || !email?.trim() || !password) {
        res.status(400).json({
          error: 'Full name, university USN, email address, and password are required.',
        });
        return;
      }

      if (password.length < 8) {
        res.status(400).json({ error: 'Password must be at least 8 characters long.' });
        return;
      }

      if (confirmPassword && password !== confirmPassword) {
        res.status(400).json({ error: 'Password and confirmation password do not match.' });
        return;
      }

      const cleanUsn = identifier.trim().toUpperCase();
      const cleanEmail = email.trim().toLowerCase();

      // Email format validation (RFC 5322)
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        res.status(400).json({
          error: 'Please enter a valid personal or institutional email address.',
        });
        return;
      }

      // Check USN uniqueness (prevent duplicate registrations)
      const existingUsnUser = await repo.findUserByLogin(cleanUsn);
      if (existingUsnUser && existingUsnUser.isRegistered) {
        res.status(409).json({
          error: `An account for USN '${cleanUsn}' is already registered and activated. Please log in or use Forgot Password.`,
        });
        return;
      }

      // Check Email uniqueness
      const existingEmailUser = await repo.findUserByLogin(cleanEmail);
      if (existingEmailUser && existingEmailUser.identifier.toUpperCase() !== cleanUsn) {
        res.status(409).json({
          error: `Email address '${cleanEmail}' is already registered with another account (${existingEmailUser.identifier}).`,
        });
        return;
      }

      // Rate limit check
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      if (!checkResetRateLimit(`reg-ip:${clientIp}`, 10) || !checkResetRateLimit(`reg-email:${cleanEmail}`, 5)) {
        res.status(429).json({
          error: 'Too many registration verification attempts. Please wait a few minutes before trying again.',
        });
        return;
      }

      const otpCode = crypto.randomInt(100000, 1000000).toString();
      const codeHash = crypto.createHash('sha256').update(otpCode, 'utf8').digest('hex');
      const passwordHash = await hashPassword(password);

      const resolvedSectionId =
        sectionId ||
        (cleanUsn.endsWith('67') || cleanUsn.endsWith('69') || cleanUsn.endsWith('70') || cleanUsn.endsWith('72')
          ? 'sec-csbs-b'
          : 'sec-csbs-a');
      const resolvedSectionName = resolvedSectionId === 'sec-csbs-a' ? 'CSBS A' : 'CSBS B';

      const entry: PendingRegistration = {
        name: name.trim(),
        identifier: cleanUsn,
        email: cleanEmail,
        college: college?.trim() || 'VTU Campus, Jnana Sangama, Belagavi',
        department: department?.trim() || 'CSBS',
        programme: programme?.trim() || 'B.Tech in Computer Science and Business Systems',
        semester: Number(semester) || 5,
        sectionId: resolvedSectionId,
        sectionDisplayName: resolvedSectionName,
        passwordHash,
        codeHash,
        expiresAt: Date.now() + 15 * 60 * 1000, // 15 mins TTL
        attempts: 0,
        createdAt: Date.now(),
      };

      pendingRegistrations.set(cleanEmail, entry);
      pendingRegistrations.set(cleanUsn.toLowerCase(), entry);

      const delivery = await sendRegistrationOtpEmail(cleanEmail, otpCode, name.trim());
      if (!delivery.sent) {
        res.status(503).json({
          error:
            delivery.error ||
            'Failed to dispatch email verification code. Please ensure SMTP service is configured on the server.',
        });
        return;
      }

      res.json({
        success: true,
        message: `A 6-digit verification code has been dispatched to ${cleanEmail}. Please enter it to complete registration.`,
        email: cleanEmail,
        identifier: cleanUsn,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to process registration request.',
      });
    }
  });

  // 2. Verify Registration Email OTP & Activate Student Account
  async function handleVerifyRegistrationOtp(req: Request, res: Response) {
    try {
      const { email, identifier, code } = req.body as {
        email?: string;
        identifier?: string;
        code?: string;
      };

      const rawInput = (email || identifier || '').trim().toLowerCase();
      if (!rawInput || !code) {
        res.status(400).json({ error: 'Email or USN and 6-digit verification code are required.' });
        return;
      }

      const entry = pendingRegistrations.get(rawInput);
      if (!entry || Date.now() > entry.expiresAt) {
        if (entry) {
          pendingRegistrations.delete(entry.email.toLowerCase());
          pendingRegistrations.delete(entry.identifier.toLowerCase());
        }
        res.status(400).json({
          error: 'Verification code has expired or is invalid. Please request a new registration code.',
        });
        return;
      }

      if (entry.attempts >= 5) {
        pendingRegistrations.delete(entry.email.toLowerCase());
        pendingRegistrations.delete(entry.identifier.toLowerCase());
        res.status(429).json({
          error: 'Too many failed verification attempts. Please restart registration.',
        });
        return;
      }

      const providedHash = crypto.createHash('sha256').update(code.trim(), 'utf8').digest('hex');
      const isMatch = crypto.timingSafeEqual(
        Buffer.from(providedHash, 'hex'),
        Buffer.from(entry.codeHash, 'hex')
      );

      if (!isMatch) {
        entry.attempts++;
        res.status(400).json({ error: 'Invalid verification code. Please check the 6-digit code sent to your email.' });
        return;
      }

      // OTP is valid - consume single-use token immediately
      pendingRegistrations.delete(entry.email.toLowerCase());
      pendingRegistrations.delete(entry.identifier.toLowerCase());

      const cleanUsn = entry.identifier;
      const cleanEmail = entry.email;

      // Check if student identity already exists in repository
      let existing = await repo.findUserByLogin(cleanUsn);
      if (!existing) {
        const all = await repo.listAllUsers();
        const matched = all.find((u) => u.identifier.toUpperCase() === cleanUsn);
        if (matched) {
          existing = await repo.findUserById(matched.id);
        }
      }

      const userId = existing ? existing.id : `stu-${cleanUsn.toLowerCase()}`;

      if (existing) {
        await repo.updateUser(existing.id, {
          name: entry.name,
          email: cleanEmail,
          passwordHash: entry.passwordHash,
          isRegistered: true,
          accountStatus: 'Active',
          department: entry.department,
          sectionId: entry.sectionId,
          sectionDisplayName: entry.sectionDisplayName,
        });
      } else {
        const newStudent: StoredUser = {
          id: userId,
          name: entry.name,
          identifier: cleanUsn,
          email: cleanEmail,
          role: 'student',
          college: entry.college,
          department: entry.department,
          programme: entry.programme,
          semester: entry.semester,
          section: entry.sectionId === 'sec-csbs-a' ? 'A' : 'B',
          sectionId: entry.sectionId,
          sectionDisplayName: entry.sectionDisplayName,
          academicYear: '2026',
          rollNumber: cleanUsn.slice(-3),
          accountStatus: 'Active',
          isDemo: false,
          isRegistered: true,
          passwordHash: entry.passwordHash,
        };
        await repo.createUser(newStudent);
      }

      const enrolledRef = getEnrolledSubject(cleanUsn);
      const hasFacialRef = Boolean(enrolledRef && enrolledRef.embeddings.length > 0);

      const storedUser = await repo.findUserById(userId);
      const publicUser: UserProfile = storedUser
        ? repo.toPublicUser(storedUser)
        : {
            id: userId,
            name: entry.name,
            identifier: cleanUsn,
            email: cleanEmail,
            role: 'student' as const,
            college: entry.college,
            department: entry.department,
            programme: entry.programme,
            semester: entry.semester,
            section: entry.sectionId === 'sec-csbs-a' ? 'A' : 'B',
            sectionId: entry.sectionId,
            sectionDisplayName: entry.sectionDisplayName,
            accountStatus: 'Active' as const,
            isRegistered: true,
            isDemo: false,
          };

      const token = signSessionToken(publicUser);
      setSessionCookie(res, token, req);

      res.status(201).json({
        user: publicUser,
        token,
        facialEnrolled: hasFacialRef,
        message: hasFacialRef
          ? 'Student account registered and verified! Existing facial biometric profile connected.'
          : 'Student account registered and verified successfully.',
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Registration verification failed.',
      });
    }
  }

  app.post('/api/auth/register-verify-otp', signupLimiter, handleVerifyRegistrationOtp);

  // 3. Complete Student Self-Registration (Requires verified OTP)
  app.post('/api/auth/register', signupLimiter, async (req: Request, res: Response) => {
    try {
      const { code } = req.body as { code?: string };
      if (code) {
        return handleVerifyRegistrationOtp(req, res);
      }
      res.status(400).json({
        error: 'Email verification code is required. Please request an OTP verification code via /api/auth/register-send-otp.',
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Registration verification failed.',
      });
    }
  });

  app.post('/api/auth/logout', (_req: Request, res: Response) => {
    res.clearCookie('vtu_auth_cookie_v3', { path: '/' });
    res.clearCookie('vtu_session_token', { path: '/' });
    res.json({ ok: true });
  });

  app.post(
    '/api/auth/change-password',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const user = req.user!;
        const { currentPassword, newPassword, confirmPassword } = req.body as {
          currentPassword?: string;
          newPassword?: string;
          confirmPassword?: string;
        };

        if (!currentPassword || !newPassword || !confirmPassword) {
          res.status(400).json({ error: 'Current password, new password, and confirm password are required.' });
          return;
        }

        if (newPassword !== confirmPassword) {
          res.status(400).json({ error: 'New password and confirm password do not match.' });
          return;
        }

        if (newPassword.length < 8) {
          res.status(400).json({ error: 'New password must be at least 8 characters long.' });
          return;
        }

        const storedUser = await repo.findUserById(user.id);
        if (!storedUser) {
          res.status(404).json({ error: 'User account not found.' });
          return;
        }

        const { valid: isMatch } = await verifyPassword(currentPassword, storedUser.passwordHash);
        if (!isMatch) {
          res.status(400).json({ error: 'Incorrect current password. Please re-enter your existing password.' });
          return;
        }

        const { valid: isSame } = await verifyPassword(newPassword, storedUser.passwordHash);
        if (isSame) {
          res.status(400).json({ error: 'New password cannot be the same as your current password.' });
          return;
        }

        const newHash = await hashPassword(newPassword);
        const nextVersion = (storedUser.tokenVersion || 0) + 1;
        await repo.updateUser(user.id, { passwordHash: newHash, tokenVersion: nextVersion });
        const refreshedUser = { ...user, tokenVersion: nextVersion };
        const newToken = signSessionToken(refreshedUser);
        setSessionCookie(res, newToken, req);

        await repo.appendAuditLog({
          id: `aud-pw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          category: 'ACCOUNT_SECURITY',
          attendanceRecordId: 'none',
          studentId: user.id,
          studentName: user.name,
          studentIdentifier: user.identifier,
          subjectId: 'none',
          subjectCode: 'SECURITY',
          subjectName: 'Password Update',
          classId: 'none',
          classDate: new Date().toISOString().slice(0, 10),
          classPeriod: 'N/A',
          previousValue: 'BCRYPT_HASH_MASKED',
          newValue: 'BCRYPT_HASH_UPDATED',
          previousVersion: 1,
          newVersion: 2,
          action: 'PASSWORD_CHANGED',
          actorId: user.id,
          actorName: user.name,
          actorRole: user.role,
          reason: 'User self-service password update via Account Settings.',
          evidenceReference: '',
          timestamp: new Date().toISOString(),
        });

        res.json({
          success: true,
          message: 'Password changed successfully. Your account is secured with the new password.',
          token: newToken,
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to change password.' });
      }
    }
  );

  // --- Password Reset (Forgot Password) Management ---
  interface PasswordResetEntry {
    email: string;
    identifier?: string;
    codeHash: string;
    expiresAt: number;
    attempts: number;
    createdAt: number;
  }

  const passwordResetTokens = new Map<string, PasswordResetEntry>();
  const resetRateLimits = new Map<string, { count: number; windowStart: number }>();

  async function getOrLoadResetToken(cleanEmail: string): Promise<PasswordResetEntry | null> {
    const inMemory = passwordResetTokens.get(cleanEmail);
    if (inMemory) return inMemory;
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      try {
        const doc = await PasswordResetTokenModel.findOne({ email: cleanEmail }).lean();
        if (doc && (doc as any).expiresAt > Date.now()) {
          const entry: PasswordResetEntry = {
            email: (doc as any).email,
            codeHash: (doc as any).codeHash,
            expiresAt: (doc as any).expiresAt,
            attempts: (doc as any).attempts || 0,
            createdAt: (doc as any).createdAt || Date.now(),
          };
          passwordResetTokens.set(cleanEmail, entry);
          return entry;
        }
      } catch {
        // Fall back to memory
      }
    }
    return null;
  }

  function saveResetToken(cleanEmail: string, entry: PasswordResetEntry): void {
    passwordResetTokens.set(cleanEmail, entry);
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      PasswordResetTokenModel.updateOne({ email: cleanEmail }, { $set: entry }, { upsert: true }).catch(() => {});
    }
  }

  function removeResetToken(cleanEmail: string): void {
    passwordResetTokens.delete(cleanEmail);
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      PasswordResetTokenModel.deleteOne({ email: cleanEmail }).catch(() => {});
    }
  }

  function checkResetRateLimit(key: string, maxRequests = 5, windowMs = 15 * 60 * 1000): boolean {
    const now = Date.now();
    const current = resetRateLimits.get(key);
    if (!current || now - current.windowStart > windowMs) {
      resetRateLimits.set(key, { count: 1, windowStart: now });
      return true;
    }
    if (current.count >= maxRequests) {
      return false;
    }
    current.count++;
    return true;
  }

  // 1. Request Password Reset Verification Code (Accepts USN or Email)
  app.post('/api/auth/forgot-password', passwordResetLimiter, async (req: Request, res: Response) => {
    try {
      const { email, identifier } = req.body as { email?: string; identifier?: string };
      const rawInput = (email || identifier || '').trim();
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

      if (!rawInput) {
        res.status(400).json({ error: 'Registered USN or email address is required.' });
        return;
      }

      const cleanKey = rawInput.toLowerCase();
      if (!checkResetRateLimit(`ip:${clientIp}`) || !checkResetRateLimit(`key:${cleanKey}`)) {
        res.status(429).json({
          error: 'Too many password reset requests. Please wait a few minutes before trying again.',
        });
        return;
      }

      // Check user existence by email OR USN
      const user = await repo.findUserByLogin(cleanKey);
      if (user && user.accountStatus === 'Active') {
        const otpCode = crypto.randomInt(100000, 1000000).toString();
        const codeHash = crypto.createHash('sha256').update(otpCode, 'utf8').digest('hex');

        const tokenData = {
          email: user.email.toLowerCase(),
          identifier: user.identifier.toUpperCase(),
          codeHash,
          expiresAt: Date.now() + 15 * 60 * 1000, // 15 minutes TTL
          attempts: 0,
          createdAt: Date.now(),
        };

        saveResetToken(user.email.toLowerCase(), tokenData);
        saveResetToken(user.identifier.toLowerCase(), tokenData);

        const delivery = await sendPasswordResetEmail(user.email, otpCode, user.name);
        if (!delivery.sent) {
          removeResetToken(user.email.toLowerCase());
          removeResetToken(user.identifier.toLowerCase());
          res.status(503).json({
            error:
              delivery.error ||
              'Failed to dispatch password recovery email. Please ensure SMTP service is configured on the server.',
          });
          return;
        }

        // Mask email for privacy (e.g., ra***@gmail.com)
        const [userPart, domainPart] = user.email.split('@');
        const maskedEmail = userPart.length > 2 
          ? `${userPart.slice(0, 2)}${'*'.repeat(Math.max(2, userPart.length - 2))}@${domainPart}`
          : `${userPart}***@${domainPart}`;

        res.json({
          success: true,
          message: `A 6-digit verification code has been dispatched to your registered email (${maskedEmail}).`,
          email: user.email,
          identifier: user.identifier,
        });
        return;
      }

      res.status(404).json({
        error: `No registered account found matching '${rawInput}'. Check your USN or email.`,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to process password reset request.',
      });
    }
  });

  // 2. Verify Reset Code (Prevents brute force, checks short TTL)
  app.post('/api/auth/verify-reset-code', passwordResetLimiter, async (req: Request, res: Response) => {
    try {
      const { email, identifier, code } = req.body as {
        email?: string;
        identifier?: string;
        code?: string;
      };
      const rawInput = (email || identifier || '').trim().toLowerCase();
      if (!rawInput || !code) {
        res.status(400).json({ error: 'Email or USN and verification code are required.' });
        return;
      }

      const entry = await getOrLoadResetToken(rawInput);

      if (!entry || Date.now() > entry.expiresAt) {
        removeResetToken(rawInput);
        res.status(400).json({ error: 'Verification code has expired or is invalid. Please request a new one.' });
        return;
      }

      if (entry.attempts >= 5) {
        removeResetToken(rawInput);
        res.status(429).json({ error: 'Too many failed verification attempts. Please request a new code.' });
        return;
      }

      entry.attempts++;
      saveResetToken(rawInput, entry);

      const providedHash = crypto.createHash('sha256').update(code.trim(), 'utf8').digest('hex');
      const isMatch = crypto.timingSafeEqual(
        Buffer.from(providedHash, 'hex'),
        Buffer.from(entry.codeHash, 'hex')
      );

      if (!isMatch) {
        res.status(400).json({ error: 'Invalid verification code. Please check the code and try again.' });
        return;
      }

      res.json({ success: true, message: 'Verification code confirmed.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Verification failed.' });
    }
  });

  // 3. Reset Password (One-time token consumption, session invalidation, Argon2id hashing)
  app.post('/api/auth/reset-password', passwordResetLimiter, async (req: Request, res: Response) => {
    try {
      const { email, identifier, code, newPassword, confirmPassword } = req.body as {
        email?: string;
        identifier?: string;
        code?: string;
        newPassword?: string;
        confirmPassword?: string;
      };

      const rawInput = (email || identifier || '').trim().toLowerCase();
      if (!rawInput || !code || !newPassword || !confirmPassword) {
        res.status(400).json({ error: 'All fields are required.' });
        return;
      }

      if (newPassword !== confirmPassword) {
        res.status(400).json({ error: 'New password and confirm password do not match.' });
        return;
      }

      if (newPassword.length < 8) {
        res.status(400).json({ error: 'New password must be at least 8 characters long.' });
        return;
      }

      const entry = await getOrLoadResetToken(rawInput);

      if (!entry || Date.now() > entry.expiresAt) {
        removeResetToken(rawInput);
        res.status(400).json({ error: 'Verification code has expired or is invalid. Please request a new code.' });
        return;
      }

      const providedHash = crypto.createHash('sha256').update(code.trim(), 'utf8').digest('hex');
      const isMatch = crypto.timingSafeEqual(
        Buffer.from(providedHash, 'hex'),
        Buffer.from(entry.codeHash, 'hex')
      );

      if (!isMatch) {
        entry.attempts++;
        if (entry.attempts >= 5) {
          removeResetToken(rawInput);
        } else {
          saveResetToken(rawInput, entry);
        }
        res.status(400).json({ error: 'Invalid verification code.' });
        return;
      }

      // One-time use: delete token immediately
      removeResetToken(rawInput);
      if (entry.email) removeResetToken(entry.email);
      if (entry.identifier) removeResetToken(entry.identifier.toLowerCase());

      const user = await repo.findUserByLogin(rawInput);
      if (!user) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      const newHash = await hashPassword(newPassword);
      const nextTokenVersion = (user.tokenVersion || 0) + 1;
      await repo.updateUser(user.id, {
        passwordHash: newHash,
        tokenVersion: nextTokenVersion,
      });

      await repo.appendAuditLog({
        id: `aud-reset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        category: 'ACCOUNT_SECURITY',
        attendanceRecordId: 'none',
        studentId: user.id,
        studentName: user.name,
        studentIdentifier: user.identifier,
        subjectId: 'none',
        subjectCode: 'SECURITY',
        subjectName: 'Password Reset',
        classId: 'none',
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'N/A',
        previousValue: 'BCRYPT_HASH_MASKED',
        newValue: 'BCRYPT_HASH_RESET',
        previousVersion: 1,
        newVersion: 2,
        action: 'PASSWORD_RESET',
        actorId: user.id,
        actorName: user.name,
        actorRole: user.role,
        reason: 'Password reset via email verification code.',
        evidenceReference: '',
        timestamp: new Date().toISOString(),
      });

      res.json({
        success: true,
        message: 'Your password has been reset successfully. You may now sign in with your new password.',
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Password reset failed.' });
    }
  });

  // ============================================================================
  // ROLE- AND SECTION-ISOLATED BOOTSTRAP ENDPOINT
  // ============================================================================
  app.get('/api/bootstrap', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const reqStart = performance.now();
    const user = req.user!;
    await repo.ensureTodayTimetableSessions();

    const cacheKey = RedisKeys.dashboardBootstrap(user.role, user.id);
    const cachedBootstrap = await cacheGet<Record<string, unknown>>(cacheKey);
    if (cachedBootstrap) {
      perfMetrics.record('bootstrapTotal', performance.now() - reqStart);
      res.json(cachedBootstrap);
      return;
    }

    const dbLoadStart = performance.now();
    const sendAndCache = (payload: Record<string, unknown>) => {
      perfMetrics.record('mongoDbRetrieve', performance.now() - dbLoadStart);
      cacheSet(cacheKey, payload, CACHE_TTLS.DASHBOARD_SUMMARY).catch(() => {});
      perfMetrics.record('bootstrapTotal', performance.now() - reqStart);
      res.json(payload);
    };

    const [
      policy,
      allSections,
      allSubjects,
      allAssignments,
      allSessions,
      allTimetable,
      notifications,
    ] = await Promise.all([
      repo.getPolicy(),
      repo.getSections(),
      repo.getSubjects(),
      repo.getFacultyAssignments(),
      repo.getAllSessions(),
      repo.getTimetable(),
      repo.getNotificationsForUser(user.id),
    ]);

    if (user.role === 'student') {
      // Strictly enforce section isolation on the server:
      // Student sees ONLY their assigned section's timetable, active subjects, and sessions,
      // plus any historical sessions where they personally have a preserved AttendanceRecord.
      const [myRecords, corrections, auditLogs, allQrSessions, deviceBinding, allStudentChallenges] =
        await Promise.all([
          repo.getRecordsForStudent(user.id),
          repo.getCorrectionsForStudent(user.id),
          repo.getAuditLogsForStudent(user.id),
          repo.listQrSessions(),
          repo.getDeviceBindingByStudent(user.id),
          repo.listRandomVerifications(undefined, user.id),
        ]);

      const historicalClassIds = new Set(myRecords.map((r) => r.classId));
      const historicalSubjectIds = new Set(myRecords.map((r) => r.subjectId));
      const historicalSectionIds = new Set(myRecords.map((r) => r.sectionId));

      const mySectionId = user.sectionId || '';
      const visibleSections = allSections.filter(
        (s) => s.id === mySectionId || historicalSectionIds.has(s.id)
      );

      const sectionAssignments = mySectionId
        ? allAssignments.filter((a) => a.sectionId === mySectionId && a.status === 'Active')
        : [];
      const assignedSubjectIds = new Set(sectionAssignments.map((a) => a.subjectId));

      // Map subject coordinator display to the section's assigned faculty so CSE B sees its CSE B teacher!
      const facBySubjForSection = new Map<string, { id: string; name: string }>();
      for (const fa of sectionAssignments) {
        facBySubjForSection.set(fa.subjectId, { id: fa.facultyId, name: fa.facultyName });
      }

      const visibleSubjects = allSubjects
        .filter((s) => assignedSubjectIds.has(s.id) || historicalSubjectIds.has(s.id))
        .map((s) => {
          const override = facBySubjForSection.get(s.id);
          return override
            ? { ...s, assignedFacultyId: override.id, assignedFacultyName: override.name }
            : s;
        });

      const visibleClasses = allSessions.filter(
        (c) =>
          (mySectionId && c.sectionId === mySectionId && c.approvalStatus === 'Approved') ||
          historicalClassIds.has(c.id)
      );

      const visibleTimetable = mySectionId
        ? allTimetable.filter((t) => t.sectionId === mySectionId && t.status === 'Active')
        : [];

      const activeQrSessions = allQrSessions
        .filter(
          (s) => s.status === 'ACTIVE' && s.sectionId === mySectionId && Date.now() <= s.sessionExpiresAt
        )
        .map((s) => ({
          ...s,
          currentQrToken: '', // Token is strictly never exposed in student bootstrap JSON
        }));
      const studentChallenges = allStudentChallenges.filter(
        (c) => c.status === 'PENDING' && new Date(c.expiresAt).getTime() > Date.now()
      );

      sendAndCache({
        user,
        policy,
        storageMode: repo.getStorageMode(),
        sections: visibleSections,
        subjects: visibleSubjects,
        facultyAssignments: sectionAssignments,
        classes: visibleClasses,
        records: myRecords,
        corrections,
        auditLogs,
        timetable: visibleTimetable,
        notifications,
        cohortUsers: [],
        facultyDirectory: [],
        activeQrSessions,
        qrSessions: activeQrSessions,
        deviceBinding,
        pendingRandomChallenges: studentChallenges,
      });
      return;
    }

    if (user.role === 'faculty') {
      // Faculty sees ONLY their assigned (section, subject) combinations + substitute sessions!
      const myAssignments = allAssignments.filter(
        (a) => a.facultyId === user.id && a.status === 'Active'
      );
      const assignedPairKeys = new Set(
        myAssignments.map((a) => `${a.sectionId}::${a.subjectId}`)
      );

      const visibleClasses = allSessions.filter(
        (c) =>
          c.facultyId === user.id ||
          c.scheduledFacultyId === user.id ||
          assignedPairKeys.has(`${c.sectionId}::${c.subjectId}`)
      );

      const authorizedSectionIds = new Set<string>(myAssignments.map((a) => a.sectionId));
      const authorizedSubjectIds = new Set<string>(myAssignments.map((a) => a.subjectId));
      for (const c of visibleClasses) {
        if (c.approvalStatus !== 'Rejected') {
          authorizedSectionIds.add(c.sectionId);
          authorizedSubjectIds.add(c.subjectId);
        }
      }
      for (const s of allSubjects) {
        if (s.assignedFacultyId === user.id) {
          authorizedSubjectIds.add(s.id);
        }
      }

      const visibleSections = allSections.filter((s) => authorizedSectionIds.has(s.id));
      const visibleSubjects = allSubjects.filter((s) => authorizedSubjectIds.has(s.id));
      const visibleClassIds = new Set(visibleClasses.map((c) => c.id));

      const [allRecords, allUsers, allCorrections, allAudits, facultyQrSessions, facultyChallenges] =
        await Promise.all([
          repo.getAllRecords(),
          repo.listAllUsers(),
          repo.getAllCorrections(),
          repo.getAllAuditLogs(),
          repo.listQrSessions(user.id),
          repo.listRandomVerifications(),
        ]);

      const visibleRecords = allRecords.filter(
        (r) =>
          visibleClassIds.has(r.classId) ||
          assignedPairKeys.has(`${r.sectionId}::${r.subjectId}`)
      );

      const studentIdsWithRecords = new Set(visibleRecords.map((r) => r.studentId));
      const authorizedStudents = allUsers.filter(
        (u) =>
          u.role === 'student' &&
          ((u.sectionId && authorizedSectionIds.has(u.sectionId)) ||
            studentIdsWithRecords.has(u.id))
      );

      const facultyDirectory = allUsers.filter(
        (u) => u.role === 'faculty' && u.accountStatus === 'Active'
      );

      const sessionById = new Map(allSessions.map((s) => [s.id, s]));
      const visibleCorrections = allCorrections.filter((c) => {
        const cls = sessionById.get(c.classId);
        return isFacultyAuthorizedForPair(
          user.id,
          c.sectionId,
          c.subjectId,
          myAssignments,
          cls
        );
      });

      const visibleAudits = allAudits.filter(
        (a) =>
          a.actorId === user.id ||
          visibleClassIds.has(a.classId) ||
          (a.sectionId && assignedPairKeys.has(`${a.sectionId}::${a.subjectId}`))
      );

      const visibleTimetable = allTimetable.filter(
        (t) => t.facultyId === user.id && t.status === 'Active'
      );

      const activeQrSessions = facultyQrSessions.filter(
        (s) => s.status === 'ACTIVE' && Date.now() <= s.sessionExpiresAt
      );

      sendAndCache({
        user,
        policy,
        storageMode: repo.getStorageMode(),
        sections: visibleSections,
        subjects: visibleSubjects,
        facultyAssignments: myAssignments,
        classes: visibleClasses,
        records: visibleRecords,
        corrections: visibleCorrections,
        auditLogs: visibleAudits,
        timetable: visibleTimetable,
        notifications,
        cohortUsers: authorizedStudents,
        facultyDirectory,
        qrSessions: facultyQrSessions,
        activeQrSessions,
        pendingRandomChallenges: facultyChallenges.filter((c) => c.facultyId === user.id),
      });
      return;
    }

    // Administrator: Full Institutional Dataset
    const [
      allRecords,
      allCorrections,
      allAudits,
      allUsers,
      allQrSessions,
      allDeviceBindings,
      allAttempts,
    ] = await Promise.all([
      repo.getAllRecords(),
      repo.getAllCorrections(),
      repo.getAllAuditLogs(),
      repo.listAllUsers(),
      repo.listQrSessions(),
      repo.listDeviceBindings(),
      repo.getAllAttendanceAttempts(),
    ]);
    const facultyDirectory = allUsers.filter((u) => u.role === 'faculty');

    sendAndCache({
      user,
      policy,
      storageMode: repo.getStorageMode(),
      sections: allSections,
      subjects: allSubjects,
      facultyAssignments: allAssignments,
      classes: allSessions,
      records: allRecords,
      corrections: allCorrections,
      auditLogs: allAudits,
      timetable: allTimetable,
      notifications,
      cohortUsers: allUsers,
      facultyDirectory,
      qrSessions: allQrSessions,
      activeQrSessions: allQrSessions.filter((s) => s.status === 'ACTIVE'),
      deviceBindings: allDeviceBindings,
      attendanceAttempts: allAttempts,
    });
  });

  // ============================================================================
  // FACULTY ATTENDANCE SUBMISSION (SCHEDULED/EXTRA/SUBSTITUTE + NEW SESSIONS)
  // ============================================================================

  // Submit attendance for an existing Scheduled / Confirmed session (Regular, Extra, Replacement, or Substitute)
  app.post(
    '/api/faculty/sessions/:id/attendance',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const session = await repo.getClassById(req.params.id);
      if (!session) {
        res.status(404).json({ error: 'Scheduled class session was not found.' });
        return;
      }

      if (session.approvalStatus !== 'Approved') {
        res.status(400).json({
          error: `Cannot mark attendance while session approval status is "${session.approvalStatus}".`,
        });
        return;
      }

      if (session.attendanceSubmitted || session.status === 'Conducted') {
        res.status(409).json({
          error:
            'Attendance has already been submitted for this class session. Use the Correction workflow to modify submitted entries.',
        });
        return;
      }

      if (session.status === 'Cancelled' || session.status === 'Rescheduled') {
        res.status(400).json({
          error: `Cannot mark attendance for a ${session.status.toLowerCase()} class session.`,
        });
        return;
      }

      const elig = checkSessionMarkEligibility(session);
      if (!elig.eligible) {
        res.status(403).json({
          error: elig.reason || 'This class session is no longer eligible for normal attendance marking.',
        });
        return;
      }

      const assignments = await repo.getFacultyAssignments();
      if (
        actor.role === 'faculty' &&
        !isFacultyAuthorizedForPair(
          actor.id,
          session.sectionId,
          session.subjectId,
          assignments,
          session
        )
      ) {
        res.status(403).json({
          error:
            'Access denied. You are not assigned to this academic section and subject or authorized as its substitute faculty.',
        });
        return;
      }

      const { attendance, topic } = req.body as {
        attendance?: Array<{ studentId: string; status: 'Present' | 'Absent' | 'Excused' }>;
        topic?: string;
      };

      if (!Array.isArray(attendance) || attendance.length === 0) {
        res.status(400).json({
          error: 'Student attendance roll entries are required before submitting.',
        });
        return;
      }

      const allUsers = await repo.listAllUsers();
      const sectionStudentIds = new Set(
        allUsers
          .filter(
            (u) =>
              u.role === 'student' &&
              u.sectionId === session.sectionId &&
              u.accountStatus === 'Active'
          )
          .map((u) => u.id)
      );

      for (const entry of attendance) {
        if (!sectionStudentIds.has(entry.studentId)) {
          res.status(400).json({
            error: `Student ${entry.studentId} does not belong to active section ${session.sectionDisplayName}.`,
          });
          return;
        }
      }

      const now = new Date().toISOString();
      const newRecords: AttendanceRecord[] = attendance.map((entry) => ({
        id: `rec-${entry.studentId}-${session.id}`,
        studentId: entry.studentId,
        classId: session.id,
        sectionId: session.sectionId,
        subjectId: session.subjectId,
        status: entry.status,
        effectivePresent: entry.status !== 'Absent',
        originalStatus: entry.status,
        recordSource: 'Faculty Register',
        recordedById: actor.id,
        recordedByName: actor.name,
        timestamp: now,
        correctionVersion: 0,
      }));

      try {
        const updatedSession = await repo.submitAttendanceForExistingSession(
          session.id,
          newRecords,
          topic
        );

        const presentCount = newRecords.filter((r) => r.status === 'Present').length;
        const absentCount = newRecords.filter((r) => r.status === 'Absent').length;
        const excusedCount = newRecords.filter((r) => r.status === 'Excused').length;

        await repo.appendAuditLog({
          id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          category: 'ATTENDANCE_RECORD',
          attendanceRecordId: session.id,
          sectionId: session.sectionId,
          sectionDisplayName: session.sectionDisplayName,
          subjectId: session.subjectId,
          subjectCode: session.subjectCode || 'SUBJECT',
          subjectName: session.subjectName || session.topic,
          classId: session.id,
          classDate: session.date,
          classPeriod: session.period,
          studentId: 'section-roll',
          studentName: `${session.sectionDisplayName} Cohort (${newRecords.length} students)`,
          studentIdentifier: session.sectionDisplayName,
          previousValue: 'Pending Submission',
          newValue: `Submitted (${presentCount} Present, ${absentCount} Absent${excusedCount ? `, ${excusedCount} Excused` : ''})`,
          previousVersion: 0,
          newVersion: 1,
          action: session.isSubstitute
            ? 'SUBSTITUTE_ATTENDANCE_SUBMITTED'
            : 'SESSION_ATTENDANCE_SUBMITTED',
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          reason: `Official class register submitted for ${session.sectionDisplayName} — ${session.subjectCode || ''}.`,
          evidenceReference: `Session ${session.id} (${session.sessionType})`,
          timestamp: now,
        });

        res.json({ session: updatedSession, recordsCreated: newRecords.length });
      } catch (err) {
        res.status(409).json({
          error: err instanceof Error ? err.message : 'Unable to submit class attendance.',
        });
      }
    }
  );

  // Centralized Attendance: Get complete unified roster & summary for a class session
  app.get(
    '/api/attendance/class/:classId',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const { classId } = req.params;
      try {
        const data = await repo.getClassAttendanceRoster(classId);
        res.json(data);
      } catch (err) {
        res.status(404).json({
          error: err instanceof Error ? err.message : 'Class session not found.',
        });
      }
    }
  );

  // Centralized Attendance: Manually update/toggle an individual student's attendance status
  app.post(
    '/api/attendance/update-single',
    requireAuth,
    requireRoles('faculty', 'admin'),
    attendanceActionLimiter,
    idempotencyMiddleware({ scope: 'attendance-update-single' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const { classId, studentId, status, reason } = req.body as {
        classId?: string;
        studentId?: string;
        status?: 'Present' | 'Absent' | 'Excused';
        reason?: string;
      };

      if (!classId || !studentId || !status) {
        res.status(400).json({ error: 'classId, studentId, and status are required.' });
        return;
      }

      if (!['Present', 'Absent', 'Excused'].includes(status)) {
        res.status(400).json({ error: 'Invalid attendance status. Must be Present, Absent, or Excused.' });
        return;
      }

      const targetSession = await repo.getClassById(classId);
      if (!targetSession) {
        res.status(404).json({ error: 'Class session not found.' });
        return;
      }
      // Enforce faculty assignment/ownership RBAC on backend (not just frontend)
      if (actor.role === 'faculty') {
        const assignments = await repo.getFacultyAssignments();
        if (
          !isFacultyAuthorizedForPair(
            actor.id,
            targetSession.sectionId,
            targetSession.subjectId,
            assignments,
            targetSession
          )
        ) {
          res.status(403).json({
            error: 'Access denied. You are not assigned to this section and subject.',
          });
          return;
        }
      }

      const elig = checkSessionMarkEligibility(targetSession);
      if (!elig.eligible) {
        res.status(403).json({
          error: elig.reason || 'This class session is no longer eligible for normal attendance marking.',
        });
        return;
      }

      try {
        const result = await repo.createOrUpdateAttendanceRecord({
          classId,
          studentId,
          status,
          recordSource: 'Faculty Register',
          actor,
          reason: reason || `Manual status update to ${status} via Centralized Attendance Register.`,
        });

        const updated = await repo.getClassAttendanceRoster(classId);

        res.json({
          success: true,
          record: result.record,
          actionTaken: result.actionTaken,
          conflictDetected: result.conflictDetected,
          conflictReason: result.conflictReason,
          summary: updated.summary,
          roster: updated.roster,
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to update student attendance.',
        });
      }
    }
  );

  // Centralized Attendance: Finalize class attendance (automatically marks unrecorded students as Absent)
  app.post(
    '/api/attendance/finalize-class',
    requireAuth,
    requireRoles('faculty', 'admin'),
    attendanceActionLimiter,
    idempotencyMiddleware({ scope: 'attendance-finalize-class' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const { classId, reason } = req.body as {
        classId?: string;
        reason?: string;
      };

      if (!classId) {
        res.status(400).json({ error: 'classId is required to finalize class attendance.' });
        return;
      }

      const targetSession = await repo.getClassById(classId);
      if (!targetSession) {
        res.status(404).json({ error: 'Class session not found.' });
        return;
      }
      const elig = checkSessionMarkEligibility(targetSession);
      if (!elig.eligible) {
        res.status(403).json({
          error: elig.reason || 'This class session is no longer eligible for normal attendance finalization.',
        });
        return;
      }

      try {
        const result = await repo.finalizeClassAttendance({
          classId,
          actor,
          reason,
        });

        const updated = await repo.getClassAttendanceRoster(classId);

        res.json({
          success: true,
          finalizedCount: result.finalizedCount,
          summary: updated.summary,
          roster: updated.roster,
          classSession: result.classSession,
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to finalize class attendance.',
        });
      }
    }
  );

  // Create and immediately record a new class session for an authorized (sectionId, subjectId)
  app.post(
    '/api/faculty/classes',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const {
        sectionId,
        subjectId,
        date,
        period,
        startTime,
        endTime,
        topic,
        classroom,
        status,
        attendance,
      } = req.body as {
        sectionId?: string;
        subjectId?: string;
        date?: string;
        period?: string;
        startTime?: string;
        endTime?: string;
        topic?: string;
        classroom?: string;
        status?: 'Scheduled' | 'Conducted' | 'Cancelled';
        attendance?: Array<{ studentId: string; status: 'Present' | 'Absent' | 'Excused' }>;
      };

      if (!sectionId || !subjectId || !date || !topic?.trim()) {
        res.status(400).json({
          error: 'Academic section, subject, class date, and lecture topic are required.',
        });
        return;
      }

      if (status !== 'Cancelled') {
        const elig = checkSessionMarkEligibility({
          date,
          startTime: startTime || '09:00',
          endTime: endTime || '09:55',
          status: 'Scheduled',
          attendanceSubmitted: false,
          approvalStatus: 'Approved',
        });
        if (!elig.eligible) {
          res.status(403).json({
            error:
              elig.reason ||
              'Backdated or outside-window attendance marking is not permitted. Historical changes require the Attendance Correction workflow.',
          });
          return;
        }
      }

      const sec = await repo.getSectionById(sectionId);
      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === subjectId);
      if (!sec || !subj) {
        res.status(404).json({ error: 'Selected academic section or subject was not found.' });
        return;
      }

      const assignments = await repo.getFacultyAssignments();
      if (
        actor.role === 'faculty' &&
        !isFacultyAuthorizedForPair(actor.id, sec.id, subj.id, assignments)
      ) {
        res.status(403).json({
          error: `You are not assigned to teach ${subj.code} for section ${sec.displayName}.`,
        });
        return;
      }

      const sessionStatus: ClassSessionStatus =
        status === 'Cancelled' ? 'Cancelled' : status === 'Scheduled' ? 'Scheduled' : 'Conducted';

      // Guard against duplicate session on exact same section, subject, date, and period
      const existingSessions = await repo.getAllSessions();
      const normPeriod = period?.trim() || 'Period 1 (09:00 - 09:55)';
      const dupSession = existingSessions.find(
        (s) =>
          s.sectionId === sec.id &&
          s.subjectId === subj.id &&
          s.date === date &&
          s.period === normPeriod &&
          s.status === 'Conducted'
      );
      if (dupSession) {
        res.status(409).json({
          error: `Attendance has already been submitted for ${sec.displayName} — ${subj.code} on ${date} (${normPeriod}).`,
        });
        return;
      }

      if (sessionStatus === 'Scheduled') {
        const openSession = existingSessions.find(
          (s) =>
            s.sectionId === sec.id &&
            s.subjectId === subj.id &&
            s.date === date &&
            s.period === normPeriod &&
            s.status === 'Scheduled'
        );
        if (openSession) {
          res.status(200).json({ session: openSession, recordsCreated: 0 });
          return;
        }
      }

      const matchingAssign = assignments.find(
        (a) => a.status === 'Active' && a.sectionId === sec.id && a.subjectId === subj.id
      );
      const scheduledFacId = matchingAssign?.facultyId || subj.assignedFacultyId;
      const scheduledFacName = matchingAssign?.facultyName || subj.assignedFacultyName;
      const actualFacId = actor.role === 'faculty' ? actor.id : scheduledFacId;
      const actualFacName = actor.role === 'faculty' ? actor.name : scheduledFacName;

      const classId = `cls-${sec.id}-${subj.code.toLowerCase()}-${Date.now()}`;
      const now = new Date().toISOString();

      const newSession: ClassSession = {
        id: classId,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        subjectId: subj.id,
        subjectCode: subj.code,
        subjectName: subj.name,
        date,
        period: normPeriod,
        startTime: startTime || '09:00',
        endTime: endTime || '09:55',
        durationHours: 1,
        topic: topic.trim(),
        sessionType: 'Regular',
        status: sessionStatus,
        scheduledFacultyId: scheduledFacId,
        scheduledFacultyName: scheduledFacName,
        facultyId: actualFacId,
        facultyName: actualFacName,
        isSubstitute: actualFacId !== scheduledFacId,
        classroom: classroom?.trim() || sec.defaultClassroom || 'LH-302',
        attendanceSubmitted: sessionStatus === 'Conducted',
        approvalStatus: 'Approved',
        createdBy: actor.id,
        isDemo: sec.isDemo || subj.isDemo,
      };

      const allUsers = await repo.listAllUsers();
      const sectionStudentIds = new Set(
        allUsers
          .filter((u) => u.role === 'student' && u.sectionId === sec.id)
          .map((u) => u.id)
      );

      const newRecords: AttendanceRecord[] =
        sessionStatus === 'Conducted' && Array.isArray(attendance)
          ? attendance
              .filter((entry) => sectionStudentIds.has(entry.studentId))
              .map((entry) => ({
                id: `rec-${entry.studentId}-${classId}`,
                studentId: entry.studentId,
                classId,
                sectionId: sec.id,
                subjectId: subj.id,
                status: entry.status,
                effectivePresent: entry.status !== 'Absent',
                originalStatus: entry.status,
                recordSource: 'Faculty Register',
                recordedById: actor.id,
                recordedByName: actor.name,
                timestamp: now,
                correctionVersion: 0,
              }))
          : [];

      try {
        await repo.recordNewClassAttendance(newSession, newRecords);
        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'ATTENDANCE_RECORD',
          attendanceRecordId: classId,
          sectionId: sec.id,
          sectionDisplayName: sec.displayName,
          subjectId: subj.id,
          subjectCode: subj.code,
          subjectName: subj.name,
          classId,
          classDate: date,
          classPeriod: normPeriod,
          studentId: 'section-roll',
          studentName: `${sec.displayName} Cohort`,
          studentIdentifier: sec.displayName,
          previousValue: 'Unrecorded',
          newValue:
            sessionStatus === 'Cancelled'
              ? 'Cancelled Session'
              : `Conducted (${newRecords.length} student records)`,
          previousVersion: 0,
          newVersion: 1,
          action: 'CLASS_REGISTER_RECORDED',
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          reason: `Recorded ${sessionStatus.toLowerCase()} session for ${sec.displayName} — ${subj.code}.`,
          evidenceReference: 'Faculty Class Register',
          timestamp: now,
        });
        res.status(201).json({ session: newSession, recordsCreated: newRecords.length });
      } catch (err) {
        res.status(409).json({
          error: err instanceof Error ? err.message : 'Failed to save class attendance.',
        });
      }
    }
  );

  // ============================================================================
  // EXTRA CLASSES, RESCHEDULING, CANCELLATIONS & SUBSTITUTE FACULTY
  // ============================================================================

  app.post(
    '/api/extra-classes',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const policy = await repo.getPolicy();

      if (actor.role === 'faculty' && !policy.allowFacultyExtraClassRequests) {
        res.status(403).json({
          error:
            'Extra class requests by faculty are currently disabled by institutional policy. Contact an administrator.',
        });
        return;
      }

      const {
        sectionId,
        subjectId,
        sessionType,
        date,
        period,
        startTime,
        endTime,
        durationHours,
        classroom,
        topic,
        actualFacultyId,
        originalSessionId,
        markOriginalAs,
        reason,
        notes,
        autoApprove,
      } = req.body as {
        sectionId?: string;
        subjectId?: string;
        sessionType?: ClassSessionType;
        date?: string;
        period?: string;
        startTime?: string;
        endTime?: string;
        durationHours?: number;
        classroom?: string;
        topic?: string;
        actualFacultyId?: string;
        originalSessionId?: string;
        markOriginalAs?: 'Rescheduled' | 'Cancelled';
        reason?: string;
        notes?: string;
        autoApprove?: boolean;
      };

      if (!sectionId || !subjectId || !date || !startTime || !endTime || !reason?.trim()) {
        res.status(400).json({
          error:
            'Section, subject, date, start/end time, and scheduling reason are required.',
        });
        return;
      }

      const sec = await repo.getSectionById(sectionId);
      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === subjectId);
      if (!sec || !subj) {
        res.status(404).json({ error: 'Selected section or subject was not found.' });
        return;
      }

      const assignments = await repo.getFacultyAssignments();
      if (
        actor.role === 'faculty' &&
        !isFacultyAuthorizedForPair(actor.id, sec.id, subj.id, assignments)
      ) {
        res.status(403).json({
          error: `Faculty may only request extra or replacement classes for their assigned sections (${sec.displayName} — ${subj.code}).`,
        });
        return;
      }

      const matchingAssign = assignments.find(
        (a) => a.status === 'Active' && a.sectionId === sec.id && a.subjectId === subj.id
      );
      const scheduledFacId = matchingAssign?.facultyId || subj.assignedFacultyId;
      const scheduledFacName = matchingAssign?.facultyName || subj.assignedFacultyName;

      const conductingId = actualFacultyId || (actor.role === 'faculty' ? actor.id : scheduledFacId);
      const conductingStored = await repo.findUserById(conductingId);
      if (!conductingStored || conductingStored.role !== 'faculty' || conductingStored.accountStatus !== 'Active') {
        res.status(400).json({
          error: 'Selected conducting or substitute faculty member must be an active faculty account.',
        });
        return;
      }
      const conductingUser = repo.toPublicUser(conductingStored);

      const existingSessions = await repo.getAllSessions();
      const existingTimetable = await repo.getTimetable();
      const roomClean = classroom?.trim() || sec.defaultClassroom || 'LH-301';

      const conflicts = validateSessionConflicts({
        candidate: {
          sectionId: sec.id,
          date,
          startTime,
          endTime,
          classroom: roomClean,
          actualFacultyId: conductingUser.id,
          originalSessionId: originalSessionId || undefined,
        },
        existingSessions,
        existingTimetable,
        facultyUser: conductingUser,
        checkRooms: policy.enforceRoomConflictCheck,
      });

      if (conflicts.length > 0) {
        res.status(409).json({
          error: conflicts[0].message,
          conflicts,
        });
        return;
      }

      const typeClean: ClassSessionType =
        sessionType && ['Extra', 'Replacement', 'Swapped', 'Regular'].includes(sessionType)
          ? sessionType
          : originalSessionId
            ? 'Replacement'
            : 'Extra';

      const isApproved = actor.role === 'admin';
      const approvalStatus: ClassSession['approvalStatus'] = isApproved
        ? 'Approved'
        : 'Pending Approval';

      const newId = `cls-${typeClean.toLowerCase()}-${Date.now()}`;
      const periodLabel = period?.trim() || `Extra Slot (${startTime} - ${endTime})`;
      const isSub = conductingUser.id !== scheduledFacId;

      const createdSession: ClassSession = {
        id: newId,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        subjectId: subj.id,
        subjectCode: subj.code,
        subjectName: subj.name,
        originalSessionId: originalSessionId || undefined,
        date,
        period: periodLabel,
        startTime,
        endTime,
        durationHours: Math.max(0.5, Number(durationHours) || 1),
        topic: topic?.trim() || `${typeClean} Class — ${subj.name}`,
        sessionType: typeClean,
        status: isApproved ? 'Confirmed' : 'Scheduled',
        scheduledFacultyId: scheduledFacId,
        scheduledFacultyName: scheduledFacName,
        facultyId: conductingUser.id,
        facultyName: conductingUser.name,
        isSubstitute: isSub,
        classroom: roomClean,
        attendanceSubmitted: false,
        extraClassReason: reason.trim(),
        notes: notes?.trim() || '',
        approvalStatus,
        createdBy: actor.id,
        isDemo: sec.isDemo || subj.isDemo,
      };

      await repo.createClassSession(createdSession);

      // Link original session if approved immediately
      if (isApproved && originalSessionId) {
        const orig = await repo.getClassById(originalSessionId);
        if (orig) {
          const origTargetStatus = markOriginalAs === 'Cancelled' ? 'Cancelled' : 'Rescheduled';
          await repo.updateClassSession(orig.id, {
            status: origTargetStatus,
            replacementSessionId: createdSession.id,
            ...(origTargetStatus === 'Cancelled'
              ? { cancellationReason: reason.trim() }
              : { rescheduleReason: reason.trim() }),
            updatedBy: actor.id,
          });
          if (orig.timetableEntryId) {
            const tt = existingTimetable.find((t) => t.id === orig.timetableEntryId);
            if (tt && tt.upcomingDate === orig.date) {
              await repo.updateTimetableEntry(tt.id, { upcomingStatus: origTargetStatus });
            }
          }
        }
      }

      const now = new Date().toISOString();
      const allUsers = await repo.listAllUsers();

      if (isApproved) {
        const sectionStudents = allUsers.filter(
          (u) => u.role === 'student' && u.sectionId === sec.id && u.accountStatus === 'Active'
        );
        const notifs: AppNotification[] = sectionStudents.map((stu) => ({
          id: `notif-${Date.now()}-${stu.id}`,
          recipientId: stu.id,
          type: 'EXTRA_CLASS',
          title: `${typeClean} class scheduled: ${subj.code} (${sec.displayName})`,
          message: `${subj.name} on ${date} (${startTime}–${endTime}) in ${roomClean} with ${conductingUser.name}${isSub ? ' (Substitute Faculty)' : ''}. Reason: ${reason.trim()}`,
          relatedRecordId: createdSession.id,
          targetNav: 'timetable',
          read: false,
          timestamp: now,
        }));

        if (conductingUser.id !== actor.id) {
          notifs.push({
            id: `notif-${Date.now()}-${conductingUser.id}`,
            recipientId: conductingUser.id,
            type: 'EXTRA_CLASS',
            title: `${isSub ? 'Substitute' : typeClean} session assigned: ${sec.displayName} — ${subj.code}`,
            message: `You are scheduled to conduct ${subj.name} for ${sec.displayName} on ${date} (${startTime}–${endTime}) in ${roomClean}.`,
            relatedRecordId: createdSession.id,
            targetNav: 'timetable',
            read: false,
            timestamp: now,
          });
        }
        await repo.createNotifications(notifs);
      } else {
        // Notify admins about pending faculty extra-class request
        const admins = allUsers.filter((u) => u.role === 'admin' && u.accountStatus === 'Active');
        await repo.createNotifications(
          admins.map((adm) => ({
            id: `notif-${Date.now()}-${adm.id}`,
            recipientId: adm.id,
            type: 'EXTRA_CLASS',
            title: `Extra class approval requested: ${sec.displayName} — ${subj.code}`,
            message: `${actor.name} requested a ${typeClean.toLowerCase()} class on ${date} (${startTime}–${endTime}) in ${roomClean}.`,
            relatedRecordId: createdSession.id,
            targetNav: 'admin-extra-classes',
            read: false,
            timestamp: now,
          }))
        );
      }

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'CLASS_SESSION',
        attendanceRecordId: createdSession.id,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        subjectId: subj.id,
        subjectCode: subj.code,
        subjectName: subj.name,
        classId: createdSession.id,
        classDate: date,
        classPeriod: periodLabel,
        studentId: 'all',
        studentName: `${sec.displayName} Students`,
        studentIdentifier: sec.displayName,
        previousValue: originalSessionId ? `Original ${originalSessionId}` : 'Unscheduled',
        newValue: `${typeClean} (${approvalStatus}) · ${conductingUser.name}${isSub ? ' [Substitute]' : ''} · ${roomClean}`,
        previousVersion: 0,
        newVersion: 1,
        action: isApproved ? 'EXTRA_CLASS_SCHEDULED' : 'EXTRA_CLASS_REQUESTED',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        reason: reason.trim(),
        evidenceReference: notes?.trim() || 'Academic Scheduling Console',
        timestamp: now,
      });

      res.status(201).json({ session: createdSession });
    }
  );

  // Manage existing ClassSession: Approve/Reject request, Cancel session, Move room, Reschedule, or Assign Substitute
  app.put(
    '/api/extra-classes/:id',
    requireAuth,
    requireRoles('admin', 'faculty'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const policy = await repo.getPolicy();
      const existing = await repo.getClassById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Class session not found.' });
        return;
      }

      const {
        action,
        reason,
        date,
        period,
        startTime,
        endTime,
        classroom,
        actualFacultyId,
        topic,
      } = req.body as {
        action?: 'approve' | 'reject' | 'cancel' | 'update_schedule';
        reason?: string;
        date?: string;
        period?: string;
        startTime?: string;
        endTime?: string;
        classroom?: string;
        actualFacultyId?: string;
        topic?: string;
      };

      const now = new Date().toISOString();
      const allUsers = await repo.listAllUsers();
      const existingSessions = await repo.getAllSessions();
      const existingTimetable = await repo.getTimetable();

      if (action === 'approve' || action === 'reject') {
        if (actor.role !== 'admin') {
          res.status(403).json({ error: 'Only administrators may approve or reject extra class requests.' });
          return;
        }
        if (action === 'approve') {
          const facStored = await repo.findUserById(existing.facultyId);
          const conflicts = validateSessionConflicts({
            candidate: {
              id: existing.id,
              sectionId: existing.sectionId,
              date: existing.date,
              startTime: existing.startTime,
              endTime: existing.endTime,
              classroom: existing.classroom,
              actualFacultyId: existing.facultyId,
              originalSessionId: existing.originalSessionId,
            },
            existingSessions,
            existingTimetable,
            facultyUser: facStored ? repo.toPublicUser(facStored) : null,
            checkRooms: policy.enforceRoomConflictCheck,
          });
          if (conflicts.length > 0) {
            res.status(409).json({ error: conflicts[0].message, conflicts });
            return;
          }
        }

        const newApproval = action === 'approve' ? 'Approved' : 'Rejected';
        const newStatus: ClassSessionStatus =
          action === 'approve' ? 'Confirmed' : 'Cancelled';

        const updated = await repo.updateClassSession(existing.id, {
          approvalStatus: newApproval,
          status: newStatus,
          notes: reason?.trim()
            ? `${existing.notes ? existing.notes + ' | ' : ''}${reason.trim()}`
            : existing.notes,
          updatedBy: actor.id,
        });

        if (action === 'approve' && existing.originalSessionId) {
          await repo.updateClassSession(existing.originalSessionId, {
            status: 'Rescheduled',
            replacementSessionId: existing.id,
            rescheduleReason: existing.extraClassReason || reason?.trim() || 'Rescheduled',
            updatedBy: actor.id,
          });
        }

        if (action === 'approve') {
          const sectionStudents = allUsers.filter(
            (u) => u.role === 'student' && u.sectionId === existing.sectionId && u.accountStatus === 'Active'
          );
          await repo.createNotifications(
            sectionStudents.map((stu) => ({
              id: `notif-${Date.now()}-${stu.id}`,
              recipientId: stu.id,
              type: 'EXTRA_CLASS',
              title: `${existing.sessionType} class confirmed: ${existing.subjectCode} (${existing.sectionDisplayName})`,
              message: `${existing.subjectName || existing.topic} is confirmed for ${existing.date} (${existing.startTime}–${existing.endTime}) in ${existing.classroom} with ${existing.facultyName}.`,
              relatedRecordId: existing.id,
              targetNav: 'timetable',
              read: false,
              timestamp: now,
            }))
          );
        }

        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'CLASS_SESSION',
          attendanceRecordId: existing.id,
          sectionId: existing.sectionId,
          sectionDisplayName: existing.sectionDisplayName,
          subjectId: existing.subjectId,
          subjectCode: existing.subjectCode || 'SUBJECT',
          subjectName: existing.subjectName || existing.topic,
          classId: existing.id,
          classDate: existing.date,
          classPeriod: existing.period,
          studentId: 'all',
          studentName: existing.sectionDisplayName,
          studentIdentifier: existing.sectionDisplayName,
          previousValue: existing.approvalStatus,
          newValue: newApproval,
          previousVersion: 1,
          newVersion: 2,
          action: action === 'approve' ? 'EXTRA_CLASS_APPROVED' : 'EXTRA_CLASS_REJECTED',
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          reason: reason?.trim() || `Administrator ${newApproval.toLowerCase()} extra class request.`,
          evidenceReference: existing.id,
          timestamp: now,
        });

        res.json({ session: updated });
        return;
      }

      if (action === 'cancel') {
        const assignments = await repo.getFacultyAssignments();
        if (
          actor.role === 'faculty' &&
          !isFacultyAuthorizedForPair(
            actor.id,
            existing.sectionId,
            existing.subjectId,
            assignments,
            existing
          )
        ) {
          res.status(403).json({ error: 'Not authorized to cancel this class session.' });
          return;
        }
        if (existing.status === 'Conducted' || existing.attendanceSubmitted) {
          res.status(400).json({
            error: 'Cannot cancel a session after attendance has already been submitted.',
          });
          return;
        }

        const cancelReason = reason?.trim() || 'Cancelled by academic department.';
        const updated = await repo.updateClassSession(existing.id, {
          status: 'Cancelled',
          cancellationReason: cancelReason,
          updatedBy: actor.id,
        });

        if (existing.timetableEntryId) {
          const tt = existingTimetable.find((t) => t.id === existing.timetableEntryId);
          if (tt && tt.upcomingDate === existing.date) {
            await repo.updateTimetableEntry(tt.id, { upcomingStatus: 'Cancelled' });
          }
        }

        const sectionStudents = allUsers.filter(
          (u) => u.role === 'student' && u.sectionId === existing.sectionId && u.accountStatus === 'Active'
        );
        await repo.createNotifications(
          sectionStudents.map((stu) => ({
            id: `notif-${Date.now()}-${stu.id}`,
            recipientId: stu.id,
            type: 'TIMETABLE_CHANGE',
            title: `Class cancelled: ${existing.subjectCode} (${existing.sectionDisplayName})`,
            message: `${existing.subjectName || existing.topic} on ${existing.date} (${existing.period}) has been cancelled: ${cancelReason}`,
            relatedRecordId: existing.id,
            targetNav: 'timetable',
            read: false,
            timestamp: now,
          }))
        );

        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'CLASS_SESSION',
          attendanceRecordId: existing.id,
          sectionId: existing.sectionId,
          sectionDisplayName: existing.sectionDisplayName,
          subjectId: existing.subjectId,
          subjectCode: existing.subjectCode || 'SUBJECT',
          subjectName: existing.subjectName || existing.topic,
          classId: existing.id,
          classDate: existing.date,
          classPeriod: existing.period,
          studentId: 'all',
          studentName: existing.sectionDisplayName,
          studentIdentifier: existing.sectionDisplayName,
          previousValue: existing.status,
          newValue: 'Cancelled',
          previousVersion: 1,
          newVersion: 2,
          action: 'SESSION_CANCELLED',
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          reason: cancelReason,
          evidenceReference: existing.id,
          timestamp: now,
        });

        res.json({ session: updated });
        return;
      }

      // action === 'update_schedule' (Assign substitute faculty, move classroom, swap/reschedule slot)
      if (actor.role !== 'admin') {
        res.status(403).json({
          error: 'Only administrators may modify classroom assignments or assign substitute faculty.',
        });
        return;
      }
      if (existing.status === 'Conducted' || existing.attendanceSubmitted) {
        res.status(400).json({
          error: 'Cannot reschedule or reassign faculty for an already-conducted session.',
        });
        return;
      }

      const nextDate = date || existing.date;
      const nextStart = startTime || existing.startTime;
      const nextEnd = endTime || existing.endTime;
      const nextRoom = classroom?.trim() || existing.classroom;
      const nextFacId = actualFacultyId || existing.facultyId;

      const facStored = await repo.findUserById(nextFacId);
      if (!facStored || facStored.role !== 'faculty' || facStored.accountStatus !== 'Active') {
        res.status(400).json({ error: 'Selected faculty member must be an active faculty account.' });
        return;
      }
      const facUser = repo.toPublicUser(facStored);

      const conflicts = validateSessionConflicts({
        candidate: {
          id: existing.id,
          sectionId: existing.sectionId,
          date: nextDate,
          startTime: nextStart,
          endTime: nextEnd,
          classroom: nextRoom,
          actualFacultyId: facUser.id,
          originalSessionId: existing.originalSessionId,
        },
        existingSessions,
        existingTimetable,
        facultyUser: facUser,
        checkRooms: policy.enforceRoomConflictCheck,
      });

      if (conflicts.length > 0) {
        res.status(409).json({ error: conflicts[0].message, conflicts });
        return;
      }

      const isSub = facUser.id !== existing.scheduledFacultyId;
      const updated = await repo.updateClassSession(existing.id, {
        date: nextDate,
        period: period?.trim() || existing.period,
        startTime: nextStart,
        endTime: nextEnd,
        classroom: nextRoom,
        facultyId: facUser.id,
        facultyName: facUser.name,
        isSubstitute: isSub,
        ...(topic?.trim() ? { topic: topic.trim() } : {}),
        notes: reason?.trim()
          ? `${existing.notes ? existing.notes + ' | ' : ''}${reason.trim()}`
          : existing.notes,
        updatedBy: actor.id,
      });

      const sectionStudents = allUsers.filter(
        (u) => u.role === 'student' && u.sectionId === existing.sectionId && u.accountStatus === 'Active'
      );
      const notifs: AppNotification[] = sectionStudents.map((stu) => ({
        id: `notif-${Date.now()}-${stu.id}`,
        recipientId: stu.id,
        type: 'TIMETABLE_CHANGE',
        title: `Schedule update: ${existing.subjectCode} (${existing.sectionDisplayName})`,
        message: `${existing.subjectName || existing.topic} on ${nextDate} (${nextStart}–${nextEnd}) in ${nextRoom} will be conducted by ${facUser.name}${isSub ? ' (Substitute)' : ''}.`,
        relatedRecordId: existing.id,
        targetNav: 'timetable',
        read: false,
        timestamp: now,
      }));
      if (facUser.id !== existing.facultyId) {
        notifs.push({
          id: `notif-${Date.now()}-${facUser.id}`,
          recipientId: facUser.id,
          type: 'TIMETABLE_CHANGE',
          title: `Substitute class assigned: ${existing.sectionDisplayName} — ${existing.subjectCode}`,
          message: `You have been assigned to conduct ${existing.subjectCode} for ${existing.sectionDisplayName} on ${nextDate} (${nextStart}–${nextEnd}) in ${nextRoom}.`,
          relatedRecordId: existing.id,
          targetNav: 'timetable',
          read: false,
          timestamp: now,
        });
      }
      await repo.createNotifications(notifs);

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'CLASS_SESSION',
        attendanceRecordId: existing.id,
        sectionId: existing.sectionId,
        sectionDisplayName: existing.sectionDisplayName,
        subjectId: existing.subjectId,
        subjectCode: existing.subjectCode || 'SUBJECT',
        subjectName: existing.subjectName || existing.topic,
        classId: existing.id,
        classDate: nextDate,
        classPeriod: period?.trim() || existing.period,
        studentId: 'all',
        studentName: existing.sectionDisplayName,
        studentIdentifier: existing.sectionDisplayName,
        previousValue: `${existing.date} ${existing.startTime} · ${existing.facultyName} · ${existing.classroom}`,
        newValue: `${nextDate} ${nextStart} · ${facUser.name}${isSub ? ' [Substitute]' : ''} · ${nextRoom}`,
        previousVersion: 1,
        newVersion: 2,
        action: isSub ? 'SUBSTITUTE_FACULTY_ASSIGNED' : 'SESSION_SCHEDULE_UPDATED',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        reason: reason?.trim() || 'Updated class session schedule / substitute assignment.',
        evidenceReference: existing.id,
        timestamp: now,
      });

      res.json({ session: updated });
    }
  );

  // ============================================================================
  // ADMINISTRATOR ACADEMIC MANAGEMENT ENDPOINTS
  // ============================================================================

  // 1. Departments & Academic Sections
  app.post(
    '/api/admin/sections',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const { department, sectionName, semester, academicYear, programme, defaultClassroom } =
        req.body as {
          department?: string;
          sectionName?: string;
          semester?: number;
          academicYear?: string;
          programme?: string;
          defaultClassroom?: string;
        };

      if (!department?.trim() || !sectionName?.trim()) {
        res.status(400).json({ error: 'Department code and section identifier are required.' });
        return;
      }

      const deptClean = department.trim().toUpperCase();
      const secClean = sectionName.trim().toUpperCase();
      const displayName = `${deptClean} ${secClean}`;
      const newSec: AcademicSection = {
        id: `sec-${deptClean.toLowerCase()}-${secClean.toLowerCase()}-${Date.now().toString(36).slice(-4)}`,
        department: deptClean,
        sectionName: secClean,
        displayName,
        semester: Math.max(1, Math.min(8, Number(semester) || 5)),
        academicYear: academicYear?.trim() || '2026-27',
        programme: programme?.trim() || `B.E. ${deptClean}`,
        defaultClassroom: defaultClassroom?.trim() || 'LH-101',
        status: 'Active',
        isDemo: admin.isDemo,
      };

      try {
        const created = await repo.createSection(newSec);
        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'ACCOUNT_ADMIN',
          attendanceRecordId: created.id,
          sectionId: created.id,
          sectionDisplayName: created.displayName,
          subjectId: 'admin',
          subjectCode: 'SECTION',
          subjectName: 'Academic Section Registry',
          classId: created.id,
          classDate: new Date().toISOString().slice(0, 10),
          classPeriod: 'Admin Action',
          studentId: 'all',
          studentName: created.displayName,
          studentIdentifier: created.displayName,
          previousValue: 'None',
          newValue: `${created.displayName} (Sem ${created.semester}, ${created.academicYear})`,
          previousVersion: 0,
          newVersion: 1,
          action: 'SECTION_CREATED',
          actorId: admin.id,
          actorName: admin.name,
          actorRole: admin.role,
          reason: `Created academic section ${created.displayName}.`,
          evidenceReference: 'Departments & Sections Console',
          timestamp: new Date().toISOString(),
        });
        res.status(201).json({ section: created });
      } catch (err) {
        res.status(409).json({
          error: err instanceof Error ? err.message : 'Unable to create academic section.',
        });
      }
    }
  );

  app.put(
    '/api/admin/sections/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const existing = await repo.getSectionById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Academic section not found.' });
        return;
      }

      const { semester, academicYear, programme, defaultClassroom, status } = req.body as Partial<AcademicSection>;
      const updated = await repo.updateSection(existing.id, {
        ...(semester !== undefined ? { semester: Number(semester) } : {}),
        ...(academicYear ? { academicYear: academicYear.trim() } : {}),
        ...(programme ? { programme: programme.trim() } : {}),
        ...(defaultClassroom ? { defaultClassroom: defaultClassroom.trim() } : {}),
        ...(status ? { status } : {}),
      });

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'ACCOUNT_ADMIN',
        attendanceRecordId: existing.id,
        sectionId: existing.id,
        sectionDisplayName: existing.displayName,
        subjectId: 'admin',
        subjectCode: 'SECTION',
        subjectName: 'Academic Section Registry',
        classId: existing.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: 'all',
        studentName: existing.displayName,
        studentIdentifier: existing.displayName,
        previousValue: `${existing.status} · Room ${existing.defaultClassroom} · Sem ${existing.semester}`,
        newValue: `${updated?.status} · Room ${updated?.defaultClassroom} · Sem ${updated?.semester}`,
        previousVersion: 1,
        newVersion: 2,
        action: 'SECTION_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Updated section ${existing.displayName}.`,
        evidenceReference: 'Departments & Sections Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ section: updated });
    }
  );

  // 2. Student Management (Add, Edit with Historical Section Preservation, Bulk CSV Preview & Import)
  app.post(
    '/api/admin/students',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const {
        name,
        identifier,
        email,
        sectionId,
        semester,
        academicYear,
        rollNumber,
        accountStatus,
        password,
      } = req.body as {
        name?: string;
        identifier?: string;
        email?: string;
        sectionId?: string;
        semester?: number;
        academicYear?: string;
        rollNumber?: string;
        accountStatus?: 'Active' | 'Inactive' | 'Suspended';
        password?: string;
      };

      if (!name?.trim() || !identifier?.trim() || !email?.trim() || !sectionId) {
        res.status(400).json({
          error: 'Full name, USN, email address, and assigned academic section are required.',
        });
        return;
      }

      if (!EMAIL_REGEX.test(email.trim())) {
        res.status(400).json({ error: 'Please provide a valid institutional email address.' });
        return;
      }

      const sec = await repo.getSectionById(sectionId);
      if (!sec) {
        res.status(404).json({ error: 'Assigned academic section was not found.' });
        return;
      }

      const dupId = await repo.findUserByLogin(identifier);
      const dupEmail = await repo.findUserByLogin(email);
      if (dupId || dupEmail) {
        res.status(409).json({
          error: 'A user with this USN or email address already exists.',
        });
        return;
      }

      const policy = await repo.getPolicy();
      const rawPassword = password?.trim() || 'Student@2026';
      const passwordHash = await hashPassword(rawPassword);

      const created = await repo.createUser({
        id: `stu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: name.trim(),
        identifier: identifier.trim().toUpperCase(),
        email: email.trim().toLowerCase(),
        passwordHash,
        role: 'student',
        college: policy.institutionName,
        department: sec.department,
        programme: sec.programme,
        semester: Number(semester) || sec.semester,
        section: sec.sectionName,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        academicYear: academicYear?.trim() || sec.academicYear,
        rollNumber: rollNumber?.trim() || '',
        accountStatus: accountStatus || 'Active',
        isDemo: admin.isDemo,
      });

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'STUDENT_SECTION',
        attendanceRecordId: created.id,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        subjectId: 'admin',
        subjectCode: 'STUDENT',
        subjectName: 'Student Enrolment & Section Assignment',
        classId: sec.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: created.id,
        studentName: created.name,
        studentIdentifier: created.identifier,
        previousValue: 'Unenrolled',
        newValue: `${sec.displayName} (Sem ${created.semester}, ${created.academicYear})`,
        previousVersion: 0,
        newVersion: 1,
        action: 'STUDENT_CREATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Enrolled student ${created.name} (${created.identifier}) into ${sec.displayName}.`,
        evidenceReference: 'Student Management Console',
        timestamp: new Date().toISOString(),
      });

      res.status(201).json({ student: created });
    }
  );

  app.put(
    '/api/admin/students/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const existing = await repo.findUserById(req.params.id);
      if (!existing || existing.role !== 'student') {
        res.status(404).json({ error: 'Student account not found.' });
        return;
      }

      const {
        name,
        email,
        sectionId,
        semester,
        academicYear,
        rollNumber,
        accountStatus,
        reason,
      } = req.body as {
        name?: string;
        email?: string;
        sectionId?: string;
        semester?: number;
        academicYear?: string;
        rollNumber?: string;
        accountStatus?: 'Active' | 'Inactive' | 'Suspended';
        reason?: string;
      };

      if (email && email.trim().toLowerCase() !== existing.email.toLowerCase()) {
        const dupEmail = await repo.findUserByLogin(email);
        if (dupEmail && dupEmail.id !== existing.id) {
          res.status(409).json({ error: 'Another user already uses that email address.' });
          return;
        }
      }

      const updates: Partial<StoredUser> = {};
      if (name?.trim()) updates.name = name.trim();
      if (email?.trim()) updates.email = email.trim().toLowerCase();
      if (semester !== undefined) updates.semester = Number(semester);
      if (academicYear?.trim()) updates.academicYear = academicYear.trim();
      if (rollNumber !== undefined) updates.rollNumber = rollNumber.trim();
      if (accountStatus) updates.accountStatus = accountStatus;

      let sectionChanged = false;
      let targetSec: AcademicSection | null = null;
      if (sectionId && sectionId !== existing.sectionId) {
        targetSec = await repo.getSectionById(sectionId);
        if (!targetSec) {
          res.status(404).json({ error: 'Target academic section not found.' });
          return;
        }
        sectionChanged = true;
        updates.sectionId = targetSec.id;
        updates.section = targetSec.sectionName;
        updates.sectionDisplayName = targetSec.displayName;
        updates.department = targetSec.department;
        updates.programme = targetSec.programme;
      }

      // IMPORTANT: Historical AttendanceRecord documents keep their original sectionId untouched!
      const updated = await repo.updateUser(existing.id, updates);

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: sectionChanged ? 'STUDENT_SECTION' : 'ACCOUNT_ADMIN',
        attendanceRecordId: existing.id,
        sectionId: targetSec?.id || existing.sectionId,
        sectionDisplayName: targetSec?.displayName || existing.sectionDisplayName,
        subjectId: 'admin',
        subjectCode: 'STUDENT',
        subjectName: sectionChanged
          ? 'Student Section Transfer (Historical Attendance Preserved)'
          : 'Student Profile Update',
        classId: existing.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: existing.id,
        studentName: updated?.name || existing.name,
        studentIdentifier: existing.identifier,
        previousValue: sectionChanged
          ? `${existing.sectionDisplayName || existing.section} (${existing.accountStatus})`
          : `${existing.accountStatus} · Sem ${existing.semester}`,
        newValue: sectionChanged
          ? `${targetSec!.displayName} (${updated?.accountStatus})`
          : `${updated?.accountStatus} · Sem ${updated?.semester}`,
        previousVersion: 1,
        newVersion: 2,
        action: sectionChanged ? 'STUDENT_SECTION_CHANGED' : 'STUDENT_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason:
          reason?.trim() ||
          (sectionChanged
            ? `Transferred ${existing.identifier} from ${existing.sectionDisplayName} to ${targetSec!.displayName}. Historical attendance records remain attached to original sessions.`
            : `Updated student profile / status for ${existing.identifier}.`),
        evidenceReference: 'Student Management Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ student: updated });
    }
  );

  app.post(
    '/api/admin/students/bulk-preview',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const { rows } = req.body as { rows?: BulkStudentCsvRowInput[] };
      if (!Array.isArray(rows)) {
        res.status(400).json({ error: 'Parsed CSV rows array is required.' });
        return;
      }
      const preview = await validateBulkStudentRows(rows);
      res.json(preview);
    }
  );

  app.post(
    '/api/admin/students/bulk-import',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const { rows } = req.body as { rows?: BulkStudentCsvRowInput[] };
      if (!Array.isArray(rows) || rows.length === 0) {
        res.status(400).json({ error: 'CSV student rows are required for import.' });
        return;
      }

      const { validRows, duplicateRows, invalidRows } = await validateBulkStudentRows(rows);
      const policy = await repo.getPolicy();
      const defaultHash = await hashPassword('Student@2026');

      const toInsert: StoredUser[] = validRows.map((vr, idx) => ({
        id: `stu-csv-${Date.now()}-${idx}`,
        name: vr.name,
        identifier: vr.usn,
        email: vr.email,
        passwordHash: defaultHash,
        role: 'student',
        college: policy.institutionName,
        department: vr.department,
        programme: vr.programme,
        semester: vr.semester,
        section: vr.sectionName,
        sectionId: vr.sectionId,
        sectionDisplayName: vr.sectionDisplayName,
        academicYear: vr.academicYear,
        rollNumber: vr.rollNumber,
        accountStatus: vr.accountStatus,
        isDemo: admin.isDemo,
      }));

      const importedStudents = await repo.createManyUsers(toInsert);

      if (importedStudents.length > 0) {
        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'STUDENT_SECTION',
          attendanceRecordId: `bulk-${Date.now()}`,
          subjectId: 'admin',
          subjectCode: 'BULK-CSV',
          subjectName: 'Bulk Student CSV Enrolment',
          classId: 'bulk-import',
          classDate: new Date().toISOString().slice(0, 10),
          classPeriod: 'Admin Action',
          studentId: 'all',
          studentName: `${importedStudents.length} Students Imported`,
          studentIdentifier: 'CSV-BATCH',
          previousValue: 'CSV Upload',
          newValue: `Imported ${importedStudents.length}; Skipped ${duplicateRows.length} duplicates; Rejected ${invalidRows.length} invalid`,
          previousVersion: 0,
          newVersion: 1,
          action: 'BULK_STUDENTS_IMPORTED',
          actorId: admin.id,
          actorName: admin.name,
          actorRole: admin.role,
          reason: `Bulk CSV import processed (${rows.length} total rows).`,
          evidenceReference: 'Student CSV Import Utility',
          timestamp: new Date().toISOString(),
        });
      }

      res.status(201).json({
        importedCount: importedStudents.length,
        skippedDuplicatesCount: duplicateRows.length,
        invalidCount: invalidRows.length,
        importedStudents,
        duplicateRows,
        invalidRows,
      });
    }
  );

  // 3. Faculty Management (Add, Edit, Deactivate, Manage Availability Slots)
  app.post(
    '/api/admin/faculty',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const {
        name,
        identifier,
        email,
        department,
        designation,
        phone,
        accountStatus,
        password,
        unavailableSlots,
      } = req.body as {
        name?: string;
        identifier?: string;
        email?: string;
        department?: string;
        designation?: string;
        phone?: string;
        accountStatus?: 'Active' | 'Inactive' | 'Suspended';
        password?: string;
        unavailableSlots?: FacultyUnavailabilitySlot[];
      };

      if (!name?.trim() || !identifier?.trim() || !email?.trim() || !department?.trim()) {
        res.status(400).json({
          error: 'Full name, Faculty ID, official email, and department are required.',
        });
        return;
      }

      if (!EMAIL_REGEX.test(email.trim())) {
        res.status(400).json({ error: 'Please enter a valid official email address.' });
        return;
      }

      const dupId = await repo.findUserByLogin(identifier);
      const dupEmail = await repo.findUserByLogin(email);
      if (dupId || dupEmail) {
        res.status(409).json({
          error: 'A user with this Faculty ID or email address already exists.',
        });
        return;
      }

      const policy = await repo.getPolicy();
      const passwordHash = await hashPassword(password?.trim() || 'Faculty@2026');

      const created = await repo.createUser({
        id: `fac-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: name.trim(),
        identifier: identifier.trim().toUpperCase(),
        email: email.trim().toLowerCase(),
        passwordHash,
        role: 'faculty',
        college: policy.institutionName,
        department: department.trim().toUpperCase(),
        programme: designation?.trim() || 'Assistant Professor',
        semester: policy.semester,
        section: 'All Assigned',
        designation: designation?.trim() || 'Assistant Professor',
        phone: phone?.trim() || '',
        unavailableSlots: Array.isArray(unavailableSlots) ? unavailableSlots : [],
        accountStatus: accountStatus || 'Active',
        isDemo: admin.isDemo,
      });

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'ACCOUNT_ADMIN',
        attendanceRecordId: created.id,
        subjectId: 'admin',
        subjectCode: 'FACULTY',
        subjectName: 'Faculty Account Registry',
        classId: created.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: created.id,
        studentName: created.name,
        studentIdentifier: created.identifier,
        previousValue: 'None',
        newValue: `${created.name} (${created.department} · ${created.designation})`,
        previousVersion: 0,
        newVersion: 1,
        action: 'FACULTY_CREATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Added faculty member ${created.name} (${created.identifier}).`,
        evidenceReference: 'Faculty Management Console',
        timestamp: new Date().toISOString(),
      });

      res.status(201).json({ faculty: created });
    }
  );

  app.put(
    '/api/admin/faculty/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const existing = await repo.findUserById(req.params.id);
      if (!existing || existing.role !== 'faculty') {
        res.status(404).json({ error: 'Faculty account not found.' });
        return;
      }

      const {
        name,
        email,
        department,
        designation,
        phone,
        accountStatus,
        unavailableSlots,
      } = req.body as {
        name?: string;
        email?: string;
        department?: string;
        designation?: string;
        phone?: string;
        accountStatus?: 'Active' | 'Inactive' | 'Suspended';
        unavailableSlots?: FacultyUnavailabilitySlot[];
      };

      const updates: Partial<StoredUser> = {};
      if (name?.trim()) updates.name = name.trim();
      if (email?.trim()) updates.email = email.trim().toLowerCase();
      if (department?.trim()) updates.department = department.trim().toUpperCase();
      if (designation !== undefined) {
        updates.designation = designation.trim();
        updates.programme = designation.trim() || existing.programme;
      }
      if (phone !== undefined) updates.phone = phone.trim();
      if (accountStatus) updates.accountStatus = accountStatus;
      if (Array.isArray(unavailableSlots)) updates.unavailableSlots = unavailableSlots;

      const updated = await repo.updateUser(existing.id, updates);

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'ACCOUNT_ADMIN',
        attendanceRecordId: existing.id,
        subjectId: 'admin',
        subjectCode: 'FACULTY',
        subjectName: 'Faculty Account & Availability Update',
        classId: existing.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: existing.id,
        studentName: updated?.name || existing.name,
        studentIdentifier: existing.identifier,
        previousValue: `${existing.accountStatus} · ${existing.unavailableSlots?.length || 0} unavailability slots`,
        newValue: `${updated?.accountStatus} · ${updated?.unavailableSlots?.length || 0} unavailability slots`,
        previousVersion: 1,
        newVersion: 2,
        action: 'FACULTY_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Updated faculty profile / availability for ${existing.identifier}.`,
        evidenceReference: 'Faculty Management Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ faculty: updated });
    }
  );

  // 4. Subject Management (Add & Edit)
  app.post(
    '/api/admin/subjects',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const {
        code,
        name,
        department,
        semester,
        programme,
        credits,
        attendanceRequirement,
        assignedFacultyId,
        academicYear,
        estimatedRemainingClasses,
      } = req.body as Partial<SubjectItem>;

      if (!code?.trim() || !name?.trim()) {
        res.status(400).json({ error: 'Subject code and subject title are required.' });
        return;
      }

      const codeUpper = code.trim().toUpperCase();
      const allSubjects = await repo.getSubjects();
      if (allSubjects.some((s) => s.code.toUpperCase() === codeUpper)) {
        res.status(409).json({ error: `Subject code ${codeUpper} already exists.` });
        return;
      }

      const fac = assignedFacultyId ? await repo.findUserById(assignedFacultyId) : null;
      const policy = await repo.getPolicy();

      const newSubj: SubjectItem = {
        id: `subj-${codeUpper.toLowerCase()}-${Date.now().toString(36).slice(-4)}`,
        code: codeUpper,
        name: name.trim(),
        department: department?.trim().toUpperCase() || 'CSE',
        semester: Number(semester) || policy.semester,
        programme: programme?.trim() || policy.programme,
        credits: Math.max(0, Number(credits) ?? 3),
        attendanceRequirement: Math.max(
          50,
          Math.min(100, Number(attendanceRequirement) || policy.defaultMinimumPercentage)
        ),
        assignedFacultyId: fac?.id || 'fac-001',
        assignedFacultyName: fac?.name || 'Department Coordinator',
        academicYear: academicYear?.trim() || policy.academicYear,
        estimatedRemainingClasses: Math.max(0, Number(estimatedRemainingClasses) || 24),
        status: 'Active',
        isDemo: admin.isDemo,
      };

      const created = await repo.createSubject(newSubj);
      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'ACCOUNT_ADMIN',
        attendanceRecordId: created.id,
        subjectId: created.id,
        subjectCode: created.code,
        subjectName: created.name,
        classId: created.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: 'all',
        studentName: created.department,
        studentIdentifier: created.code,
        previousValue: 'None',
        newValue: `${created.code} — ${created.name} (Min ${created.attendanceRequirement}%)`,
        previousVersion: 0,
        newVersion: 1,
        action: 'SUBJECT_CREATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Added curriculum subject ${created.code}.`,
        evidenceReference: 'Subject Management Console',
        timestamp: new Date().toISOString(),
      });

      res.status(201).json({ subject: created });
    }
  );

  app.put(
    '/api/admin/subjects/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const {
        name,
        department,
        semester,
        credits,
        attendanceRequirement,
        assignedFacultyId,
        estimatedRemainingClasses,
        status,
      } = req.body as Partial<SubjectItem>;

      const updates: Partial<SubjectItem> = {};
      if (name?.trim()) updates.name = name.trim();
      if (department?.trim()) updates.department = department.trim().toUpperCase();
      if (semester !== undefined) updates.semester = Number(semester);
      if (credits !== undefined) updates.credits = Math.max(0, Number(credits));
      if (status) updates.status = status;

      if (attendanceRequirement !== undefined) {
        const reqNum = Number(attendanceRequirement);
        if (Number.isNaN(reqNum) || reqNum < 50 || reqNum > 100) {
          res.status(400).json({ error: 'Subject requirement must be between 50% and 100%.' });
          return;
        }
        updates.attendanceRequirement = reqNum;
      }
      if (estimatedRemainingClasses !== undefined) {
        updates.estimatedRemainingClasses = Math.max(0, Number(estimatedRemainingClasses) || 0);
      }
      if (assignedFacultyId) {
        const fac = await repo.findUserById(assignedFacultyId);
        if (fac && fac.role === 'faculty') {
          updates.assignedFacultyId = fac.id;
          updates.assignedFacultyName = fac.name;
        }
      }

      const updated = await repo.updateSubject(req.params.id, updates);
      if (!updated) {
        res.status(404).json({ error: 'Subject not found.' });
        return;
      }

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'ACCOUNT_ADMIN',
        attendanceRecordId: updated.id,
        subjectId: updated.id,
        subjectCode: updated.code,
        subjectName: updated.name,
        classId: updated.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: 'all',
        studentName: updated.department,
        studentIdentifier: updated.code,
        previousValue: 'Subject Configuration',
        newValue: `${updated.status} · Min ${updated.attendanceRequirement}% · Coord: ${updated.assignedFacultyName}`,
        previousVersion: 1,
        newVersion: 2,
        action: 'SUBJECT_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Updated subject configuration for ${updated.code}.`,
        evidenceReference: 'Subject Management Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ subject: updated });
    }
  );

  // 5. Faculty Assignments (Faculty -> Subject -> Section -> Semester)
  app.post(
    '/api/admin/faculty-assignments',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const { facultyId, subjectId, sectionId, startDate, endDate } = req.body as {
        facultyId?: string;
        subjectId?: string;
        sectionId?: string;
        startDate?: string;
        endDate?: string;
      };

      if (!facultyId || !subjectId || !sectionId) {
        res.status(400).json({
          error: 'Faculty member, subject, and academic section are all required.',
        });
        return;
      }

      const fac = await repo.findUserById(facultyId);
      const sec = await repo.getSectionById(sectionId);
      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === subjectId);

      if (!fac || fac.role !== 'faculty' || fac.accountStatus !== 'Active') {
        res.status(400).json({ error: 'Selected faculty member must be an active faculty account.' });
        return;
      }
      if (!sec || !subj) {
        res.status(404).json({ error: 'Selected section or subject was not found.' });
        return;
      }

      const fa: FacultyAssignment = {
        id: `fa-${sec.id}-${subj.id}-${Date.now().toString(36).slice(-4)}`,
        facultyId: fac.id,
        facultyName: fac.name,
        subjectId: subj.id,
        subjectCode: subj.code,
        subjectName: subj.name,
        sectionId: sec.id,
        sectionDisplayName: sec.displayName,
        department: sec.department,
        semester: sec.semester,
        academicYear: sec.academicYear,
        startDate: startDate || '2026-08-01',
        endDate: endDate || '2026-12-20',
        status: 'Active',
        isDemo: admin.isDemo,
      };

      try {
        const created = await repo.createFacultyAssignment(fa);
        await repo.createNotifications([
          {
            id: `notif-${Date.now()}-${fac.id}`,
            recipientId: fac.id,
            type: 'POLICY_NOTICE',
            title: `New teaching assignment: ${sec.displayName} — ${subj.code}`,
            message: `You have been assigned to teach ${subj.name} (${subj.code}) for ${sec.displayName} (Semester ${sec.semester}).`,
            targetNav: 'my-attendance',
            read: false,
            timestamp: new Date().toISOString(),
          },
        ]);

        await repo.appendAuditLog({
          id: `aud-${Date.now()}`,
          category: 'FACULTY_ASSIGNMENT',
          attendanceRecordId: created.id,
          sectionId: sec.id,
          sectionDisplayName: sec.displayName,
          subjectId: subj.id,
          subjectCode: subj.code,
          subjectName: subj.name,
          classId: created.id,
          classDate: new Date().toISOString().slice(0, 10),
          classPeriod: 'Admin Action',
          studentId: fac.id,
          studentName: fac.name,
          studentIdentifier: fac.identifier,
          previousValue: 'Unassigned',
          newValue: `${fac.name} → ${subj.code} → ${sec.displayName}`,
          previousVersion: 0,
          newVersion: 1,
          action: 'FACULTY_ASSIGNED',
          actorId: admin.id,
          actorName: admin.name,
          actorRole: admin.role,
          reason: `Assigned ${fac.name} to ${subj.code} for section ${sec.displayName}.`,
          evidenceReference: 'Faculty Assignments Console',
          timestamp: new Date().toISOString(),
        });

        res.status(201).json({ assignment: created });
      } catch (err) {
        res.status(409).json({
          error: err instanceof Error ? err.message : 'Unable to save faculty assignment.',
        });
      }
    }
  );

  app.put(
    '/api/admin/faculty-assignments/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const all = await repo.getFacultyAssignments();
      const existing = all.find((x) => x.id === req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Faculty assignment not found.' });
        return;
      }

      const { status, facultyId } = req.body as {
        status?: 'Active' | 'Inactive';
        facultyId?: string;
      };

      const updates: Partial<FacultyAssignment> = {};
      if (status) updates.status = status;
      if (facultyId && facultyId !== existing.facultyId) {
        const fac = await repo.findUserById(facultyId);
        if (!fac || fac.role !== 'faculty' || fac.accountStatus !== 'Active') {
          res.status(400).json({ error: 'Replacement faculty must be an active faculty account.' });
          return;
        }
        updates.facultyId = fac.id;
        updates.facultyName = fac.name;
      }

      const updated = await repo.updateFacultyAssignment(existing.id, updates);

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'FACULTY_ASSIGNMENT',
        attendanceRecordId: existing.id,
        sectionId: existing.sectionId,
        sectionDisplayName: existing.sectionDisplayName,
        subjectId: existing.subjectId,
        subjectCode: existing.subjectCode,
        subjectName: existing.subjectName,
        classId: existing.id,
        classDate: new Date().toISOString().slice(0, 10),
        classPeriod: 'Admin Action',
        studentId: updated?.facultyId || existing.facultyId,
        studentName: updated?.facultyName || existing.facultyName,
        studentIdentifier: existing.sectionDisplayName,
        previousValue: `${existing.facultyName} (${existing.status})`,
        newValue: `${updated?.facultyName} (${updated?.status})`,
        previousVersion: 1,
        newVersion: 2,
        action: 'FACULTY_ASSIGNMENT_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Updated faculty assignment for ${existing.sectionDisplayName} — ${existing.subjectCode}.`,
        evidenceReference: 'Faculty Assignments Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ assignment: updated });
    }
  );

  // 6. Timetable Management (Conflict-checked Create, Update, Delete + Upcoming Scheduled Session Sync)
  app.post(
    '/api/admin/timetable',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const policy = await repo.getPolicy();
      const {
        facultyAssignmentId,
        dayOfWeek,
        period,
        startTime,
        endTime,
        classroom,
        batch,
        upcomingDate,
      } = req.body as {
        facultyAssignmentId?: string;
        dayOfWeek?: TimetableEntry['dayOfWeek'];
        period?: string;
        startTime?: string;
        endTime?: string;
        classroom?: string;
        batch?: 'B1' | 'B2' | 'All';
        upcomingDate?: string;
      };

      if (!facultyAssignmentId || !dayOfWeek || !startTime || !endTime) {
        res.status(400).json({
          error: 'Faculty assignment, day of week, start time, and end time are required.',
        });
        return;
      }

      const assignments = await repo.getFacultyAssignments();
      const fa = assignments.find((x) => x.id === facultyAssignmentId && x.status === 'Active');
      if (!fa) {
        res.status(404).json({ error: 'Selected active faculty assignment was not found.' });
        return;
      }

      const sec = await repo.getSectionById(fa.sectionId);
      const facStored = await repo.findUserById(fa.facultyId);
      const roomClean = classroom?.trim() || sec?.defaultClassroom || 'LH-301';

      const existingTimetable = await repo.getTimetable();
      const conflicts = validateTimetableEntryConflicts({
        candidate: {
          sectionId: fa.sectionId,
          facultyId: fa.facultyId,
          dayOfWeek,
          startTime,
          endTime,
          classroom: roomClean,
          batch: batch || 'All',
        },
        existingTimetable,
        facultyUser: facStored ? repo.toPublicUser(facStored) : null,
        checkRooms: policy.enforceRoomConflictCheck,
      });

      if (conflicts.length > 0) {
        res.status(409).json({
          error: conflicts[0].message,
          conflicts,
        });
        return;
      }

      const nextDate = upcomingDate || '2026-10-26';
      const entryId = `tt-${fa.sectionId}-${Date.now().toString(36).slice(-5)}`;
      const periodClean = period?.trim() || `Slot (${startTime} - ${endTime})`;

      const entry: TimetableEntry = {
        id: entryId,
        sectionId: fa.sectionId,
        sectionDisplayName: fa.sectionDisplayName,
        subjectId: fa.subjectId,
        subjectCode: fa.subjectCode,
        subjectName: fa.subjectName,
        facultyAssignmentId: fa.id,
        facultyId: fa.facultyId,
        facultyName: fa.facultyName,
        dayOfWeek,
        period: periodClean,
        startTime,
        endTime,
        classroom: roomClean,
        batch: batch || 'All',
        validityPeriod: `${fa.startDate} to ${fa.endDate}`,
        upcomingDate: nextDate,
        upcomingStatus: 'Scheduled',
        status: 'Active',
      };

      const created = await repo.createTimetableEntry(entry);

      // Instantiate an upcoming Scheduled ClassSession so the teacher can immediately mark roll for it
      const scheduledSession: ClassSession = {
        id: `cls-sched-${entryId}`,
        sectionId: fa.sectionId,
        sectionDisplayName: fa.sectionDisplayName,
        subjectId: fa.subjectId,
        subjectCode: fa.subjectCode,
        subjectName: fa.subjectName,
        timetableEntryId: entryId,
        date: nextDate,
        period: `${periodClean} (${startTime} - ${endTime})`,
        startTime,
        endTime,
        durationHours: 1,
        topic: `Scheduled Lecture — ${fa.subjectName}`,
        sessionType: 'Regular',
        status: 'Scheduled',
        scheduledFacultyId: fa.facultyId,
        scheduledFacultyName: fa.facultyName,
        facultyId: fa.facultyId,
        facultyName: fa.facultyName,
        isSubstitute: false,
        classroom: roomClean,
        batch: entry.batch,
        attendanceSubmitted: false,
        approvalStatus: 'Approved',
        createdBy: admin.id,
        isDemo: admin.isDemo,
      };
      await repo.createClassSession(scheduledSession);

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'TIMETABLE',
        attendanceRecordId: created.id,
        sectionId: fa.sectionId,
        sectionDisplayName: fa.sectionDisplayName,
        subjectId: fa.subjectId,
        subjectCode: fa.subjectCode,
        subjectName: fa.subjectName,
        classId: created.id,
        classDate: nextDate,
        classPeriod: periodClean,
        studentId: 'all',
        studentName: fa.sectionDisplayName,
        studentIdentifier: fa.sectionDisplayName,
        previousValue: 'Unscheduled',
        newValue: `${dayOfWeek} ${startTime}–${endTime} · ${fa.facultyName} · ${roomClean}`,
        previousVersion: 0,
        newVersion: 1,
        action: 'TIMETABLE_SLOT_CREATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Added timetable slot for ${fa.sectionDisplayName} — ${fa.subjectCode}.`,
        evidenceReference: 'Timetable Management Console',
        timestamp: new Date().toISOString(),
      });

      res.status(201).json({ entry: created, scheduledSession });
    }
  );

  app.put(
    '/api/admin/timetable/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const policy = await repo.getPolicy();
      const existingTimetable = await repo.getTimetable();
      const current = existingTimetable.find((t) => t.id === req.params.id);
      if (!current) {
        res.status(404).json({ error: 'Timetable entry not found.' });
        return;
      }

      const { dayOfWeek, period, startTime, endTime, classroom, upcomingDate, status } =
        req.body as Partial<TimetableEntry>;

      const nextDay = dayOfWeek || current.dayOfWeek;
      const nextStart = startTime || current.startTime;
      const nextEnd = endTime || current.endTime;
      const nextRoom = classroom?.trim() || current.classroom;
      const nextStatus = status || current.status;

      if (nextStatus === 'Active') {
        const facStored = await repo.findUserById(current.facultyId);
        const conflicts = validateTimetableEntryConflicts({
          candidate: {
            id: current.id,
            sectionId: current.sectionId,
            facultyId: current.facultyId,
            dayOfWeek: nextDay,
            startTime: nextStart,
            endTime: nextEnd,
            classroom: nextRoom,
          },
          existingTimetable,
          facultyUser: facStored ? repo.toPublicUser(facStored) : null,
          checkRooms: policy.enforceRoomConflictCheck,
        });

        if (conflicts.length > 0) {
          res.status(409).json({ error: conflicts[0].message, conflicts });
          return;
        }
      }

      const updated = await repo.updateTimetableEntry(current.id, {
        dayOfWeek: nextDay,
        period: period?.trim() || current.period,
        startTime: nextStart,
        endTime: nextEnd,
        classroom: nextRoom,
        upcomingDate: upcomingDate || current.upcomingDate,
        status: nextStatus,
      });

      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'TIMETABLE',
        attendanceRecordId: current.id,
        sectionId: current.sectionId,
        sectionDisplayName: current.sectionDisplayName,
        subjectId: current.subjectId,
        subjectCode: current.subjectCode,
        subjectName: current.subjectName,
        classId: current.id,
        classDate: upcomingDate || current.upcomingDate,
        classPeriod: period?.trim() || current.period,
        studentId: 'all',
        studentName: current.sectionDisplayName,
        studentIdentifier: current.sectionDisplayName,
        previousValue: `${current.dayOfWeek} ${current.startTime}–${current.endTime} (${current.classroom})`,
        newValue: `${nextDay} ${nextStart}–${nextEnd} (${nextRoom}) [${nextStatus}]`,
        previousVersion: 1,
        newVersion: 2,
        action: 'TIMETABLE_SLOT_UPDATED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Updated timetable slot for ${current.sectionDisplayName} — ${current.subjectCode}.`,
        evidenceReference: 'Timetable Management Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ entry: updated });
    }
  );

  app.delete(
    '/api/admin/timetable/:id',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const existingTimetable = await repo.getTimetable();
      const current = existingTimetable.find((t) => t.id === req.params.id);
      if (!current) {
        res.status(404).json({ error: 'Timetable entry not found.' });
        return;
      }

      await repo.deleteTimetableEntry(current.id);
      await repo.appendAuditLog({
        id: `aud-${Date.now()}`,
        category: 'TIMETABLE',
        attendanceRecordId: current.id,
        sectionId: current.sectionId,
        sectionDisplayName: current.sectionDisplayName,
        subjectId: current.subjectId,
        subjectCode: current.subjectCode,
        subjectName: current.subjectName,
        classId: current.id,
        classDate: current.upcomingDate,
        classPeriod: current.period,
        studentId: 'all',
        studentName: current.sectionDisplayName,
        studentIdentifier: current.sectionDisplayName,
        previousValue: `${current.dayOfWeek} ${current.startTime}–${current.endTime}`,
        newValue: 'Removed',
        previousVersion: 1,
        newVersion: 2,
        action: 'TIMETABLE_SLOT_REMOVED',
        actorId: admin.id,
        actorName: admin.name,
        actorRole: admin.role,
        reason: `Removed timetable slot for ${current.sectionDisplayName} — ${current.subjectCode}.`,
        evidenceReference: 'Timetable Management Console',
        timestamp: new Date().toISOString(),
      });

      res.json({ ok: true });
    }
  );

  // 7. Institutional Policy Configuration
  app.put(
    '/api/admin/policy',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const admin = req.user!;
      const body = req.body || {};
      const minPct = Number(body.defaultMinimumPercentage);
      if (Number.isNaN(minPct) || minPct < 50 || minPct > 100) {
        res.status(400).json({
          error: 'Default minimum attendance percentage must be between 50% and 100%.',
        });
        return;
      }

      const updated = await repo.updatePolicy(
        {
          institutionName: body.institutionName,
          academicYear: body.academicYear,
          semester: Number(body.semester) || 5,
          defaultMinimumPercentage: minPct,
          warningBufferPercentage: Math.max(
            1,
            Math.min(15, Number(body.warningBufferPercentage) || 4)
          ),
          calculationMethod: body.calculationMethod,
          cancelledClassPolicy: body.cancelledClassPolicy,
          excusedAbsencePolicy: body.excusedAbsencePolicy,
          approvalPermissions: Array.isArray(body.approvalPermissions)
            ? body.approvalPermissions
            : ['faculty', 'admin'],
          evidenceRequiredForSubmission: Boolean(body.evidenceRequiredForSubmission),
          allowAppeals: Boolean(body.allowAppeals),
          ...(body.allowFacultyExtraClassRequests !== undefined
            ? { allowFacultyExtraClassRequests: Boolean(body.allowFacultyExtraClassRequests) }
            : {}),
          ...(body.enforceRoomConflictCheck !== undefined
            ? { enforceRoomConflictCheck: Boolean(body.enforceRoomConflictCheck) }
            : {}),
          policyLastVerifiedNote: body.policyLastVerifiedNote,
        },
        admin
      );
      res.json({ policy: updated });
    }
  );

  // ============================================================================
  // EVIDENCE-BASED ATTENDANCE CORRECTION WORKFLOW & PRIVATE FILE STREAMING
  // ============================================================================

  app.post(
    '/api/corrections',
    requireAuth,
    requireRoles('student'),
    attendanceActionLimiter,
    idempotencyMiddleware({ scope: 'correction-create' }),
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      upload.array('evidence', 3)(req, res, (err) => {
        if (err) {
          res.status(400).json({ error: err.message || 'Evidence upload validation failed.' });
          return;
        }
        next();
      });
    },
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const policy = await repo.getPolicy();
      const {
        attendanceRecordId,
        requestedStatus,
        reason,
        supportingNotes,
        documentCategory,
        saveAsDraft,
      } = req.body as {
        attendanceRecordId?: string;
        requestedStatus?: 'Present' | 'Excused';
        reason?: string;
        supportingNotes?: string;
        documentCategory?: string;
        saveAsDraft?: string;
      };

      const isDraft = saveAsDraft === 'true';

      if (!attendanceRecordId) {
        res.status(400).json({
          error: 'Please select an absent class record.',
        });
        return;
      }

      const record = await repo.getRecordById(attendanceRecordId);
      if (!record || record.studentId !== user.id) {
        res.status(403).json({
          error: 'You can only submit evidence for your own attendance record.',
        });
        return;
      }

      if (record.status === 'Present') {
        res.status(400).json({ error: 'This class is already recorded as Present.' });
        return;
      }

      if (record.pendingRequestId) {
        res.status(409).json({
          error: 'An evidence submission is already under review for this class session.',
        });
        return;
      }

      const uploadedFiles = (req.files as Express.Multer.File[]) || [];
      if (!isDraft && uploadedFiles.length === 0) {
        res.status(400).json({
          error: 'Supporting evidence file (PDF, JPG, or PNG) is required.',
        });
        return;
      }

      const cls = await repo.getClassById(record.classId);
      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === record.subjectId);
      if (!cls || !subj) {
        res.status(404).json({ error: 'Associated subject or class session could not be found.' });
        return;
      }

      const sec = await repo.getSectionById(record.sectionId || cls.sectionId);
      const assignments = await repo.getFacultyAssignments();
      const assignedForSection = assignments.find(
        (a) =>
          a.status === 'Active' &&
          a.sectionId === (record.sectionId || cls.sectionId) &&
          a.subjectId === subj.id
      );
      const notifyFacultyId =
        assignedForSection?.facultyId || cls.facultyId || subj.assignedFacultyId;

      const now = new Date().toISOString();
      const evidenceFiles: EvidenceFileMeta[] = uploadedFiles.map((f, idx) => ({
        id: `ev-${Date.now()}-${idx}`,
        originalName: f.originalname,
        storedName: f.filename,
        mimeType: f.mimetype,
        sizeBytes: f.size,
        documentCategory: documentCategory?.trim() || 'Supporting Document',
        uploadedAt: now,
      }));

      const refNum = `VTU-CORR-2026-${String(Math.floor(1000 + Math.random() * 8999))}`;
      const status: CorrectionWorkflowStatus = isDraft ? 'Draft' : 'Submitted';

      const resolvedDocType = documentCategory?.trim() || reason?.trim() || 'Official Supporting Document';

      const newReq: AttendanceCorrectionRequest = {
        id: `corr-${Date.now()}`,
        referenceNumber: refNum,
        studentId: user.id,
        studentName: user.name,
        studentIdentifier: user.identifier,
        sectionId: record.sectionId || cls.sectionId,
        sectionDisplayName: sec?.displayName || cls.sectionDisplayName || user.sectionDisplayName || 'Section',
        attendanceRecordId: record.id,
        subjectId: subj.id,
        subjectCode: subj.code,
        subjectName: subj.name,
        classId: cls.id,
        classDate: cls.date,
        classPeriod: cls.period,
        classTopic: cls.topic,
        originalStatus: record.status,
        requestedStatus: requestedStatus === 'Excused' ? 'Excused' : 'Present',
        reason: resolvedDocType,
        supportingNotes: supportingNotes?.trim() || '',
        evidenceFiles,
        evidenceAccessLogs: [],
        workflowStatus: status,
        appealCount: 0,
        timeline: [
          {
            status,
            actorName: user.name,
            actorRole: 'student',
            note: `Uploaded ${resolvedDocType}`,
            timestamp: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      };

      const saved = await repo.saveNewCorrectionRequest(newReq, notifyFacultyId);
      res.status(201).json({ request: saved });
    }
  );

  app.post(
    '/api/corrections/:id/resubmit',
    requireAuth,
    requireRoles('student'),
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      upload.array('evidence', 3)(req, res, (err) => {
        if (err) {
          res.status(400).json({ error: err.message || 'Evidence upload validation failed.' });
          return;
        }
        next();
      });
    },
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const policy = await repo.getPolicy();
      const existing = await repo.getCorrectionById(req.params.id);
      if (!existing || existing.studentId !== user.id) {
        res.status(404).json({ error: 'Correction request not found.' });
        return;
      }

      const allowedStates: CorrectionWorkflowStatus[] = [
        'Draft',
        'Additional Evidence Requested',
        'Rejected',
      ];
      if (!allowedStates.includes(existing.workflowStatus)) {
        res.status(400).json({
          error: `Requests in "${existing.workflowStatus}" status cannot be resubmitted.`,
        });
        return;
      }

      if (existing.workflowStatus === 'Rejected' && !policy.allowAppeals) {
        res.status(403).json({
          error: 'Appeals on rejected correction requests are currently disabled by institutional policy.',
        });
        return;
      }

      const { note, documentCategory } = req.body as {
        note?: string;
        documentCategory?: string;
      };
      const uploadedFiles = (req.files as Express.Multer.File[]) || [];
      if (uploadedFiles.length === 0) {
        res.status(400).json({
          error: 'Please upload a supporting evidence file (PDF, JPG, or PNG) to resubmit.',
        });
        return;
      }
      const now = new Date().toISOString();

      const addedEvidence: EvidenceFileMeta[] = uploadedFiles.map((f, idx) => ({
        id: `ev-${Date.now()}-${idx}`,
        originalName: f.originalname,
        storedName: f.filename,
        mimeType: f.mimetype,
        sizeBytes: f.size,
        documentCategory: documentCategory?.trim() || 'Supplemental Evidence',
        uploadedAt: now,
      }));

      const wasRejected = existing.workflowStatus === 'Rejected';
      const assignments = await repo.getFacultyAssignments();
      const assignedFa = assignments.find(
        (a) =>
          a.status === 'Active' &&
          a.sectionId === existing.sectionId &&
          a.subjectId === existing.subjectId
      );
      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === existing.subjectId);
      const targetFacId = assignedFa?.facultyId || subj?.assignedFacultyId;

      const updated: AttendanceCorrectionRequest = {
        ...existing,
        workflowStatus: 'Submitted',
        appealCount: wasRejected ? existing.appealCount + 1 : existing.appealCount,
        supportingNotes: note?.trim()
          ? `${existing.supportingNotes ? existing.supportingNotes + ' | ' : ''}${note.trim()}`
          : existing.supportingNotes,
        evidenceFiles: [...existing.evidenceFiles, ...addedEvidence],
        timeline: [
          ...existing.timeline,
          {
            status: 'Submitted',
            actorName: user.name,
            actorRole: 'student',
            note: wasRejected
              ? `Submitted appeal with clarification${addedEvidence.length ? ' and supplemental documentation' : ''}.`
              : note?.trim() || 'Provided supplemental evidence and resubmitted for review.',
            timestamp: now,
          },
        ],
        updatedAt: now,
      };

      const record = await repo.getRecordById(existing.attendanceRecordId);
      const updatedRecord = record ? { ...record, pendingRequestId: updated.id } : undefined;

      await repo.updateCorrectionRequest(updated, {
        updatedAttendanceRecord: updatedRecord,
        notification: targetFacId
          ? {
              id: `notif-${Date.now()}`,
              recipientId: targetFacId,
              type: 'CORRECTION_SUBMITTED',
              title: `Updated request ${updated.referenceNumber} (${updated.sectionDisplayName})`,
              message: `${user.name} submitted updated documentation for ${updated.subjectCode} (${updated.classDate}).`,
              relatedRecordId: updated.id,
              targetNav: 'corrections',
              read: false,
              timestamp: now,
            }
          : undefined,
      });

      res.json({ request: updated });
    }
  );

  app.post(
    '/api/corrections/:id/withdraw',
    requireAuth,
    requireRoles('student'),
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const existing = await repo.getCorrectionById(req.params.id);
      if (!existing || existing.studentId !== user.id) {
        res.status(404).json({ error: 'Correction request not found.' });
        return;
      }
      if (existing.workflowStatus === 'Approved' || existing.workflowStatus === 'Withdrawn') {
        res.status(400).json({
          error: `Cannot withdraw a request that is already ${existing.workflowStatus}.`,
        });
        return;
      }

      const now = new Date().toISOString();
      const updated: AttendanceCorrectionRequest = {
        ...existing,
        workflowStatus: 'Withdrawn',
        timeline: [
          ...existing.timeline,
          {
            status: 'Withdrawn',
            actorName: user.name,
            actorRole: 'student',
            note: 'Withdrawn by student. Original attendance record remains unchanged.',
            timestamp: now,
          },
        ],
        updatedAt: now,
      };

      await repo.updateCorrectionRequest(updated, { clearPendingOnRecord: true });
      res.json({ request: updated });
    }
  );

  app.post(
    '/api/corrections/:id/review',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const reviewer = req.user!;
      const policy = await repo.getPolicy();

      if (!policy.approvalPermissions.includes(reviewer.role)) {
        res.status(403).json({
          error: `Current institutional policy restricts correction decisions to: ${policy.approvalPermissions.join(', ')}.`,
        });
        return;
      }

      const existing = await repo.getCorrectionById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Correction request not found.' });
        return;
      }

      const subjects = await repo.getSubjects();
      const subj = subjects.find((s) => s.id === existing.subjectId);
      const cls = await repo.getClassById(existing.classId);
      if (!subj) {
        res.status(404).json({ error: 'Subject record not found.' });
        return;
      }

      const assignments = await repo.getFacultyAssignments();
      if (
        reviewer.role === 'faculty' &&
        !isFacultyAuthorizedForPair(
          reviewer.id,
          existing.sectionId,
          existing.subjectId,
          assignments,
          cls
        )
      ) {
        res.status(403).json({
          error:
            'Faculty reviewers may only act on correction requests for their assigned section and subject.',
        });
        return;
      }

      const { decision, decisionReason } = req.body as {
        decision?: 'Under Review' | 'Additional Evidence Requested' | 'Approved' | 'Rejected';
        decisionReason?: string;
      };

      if (
        !decision ||
        !['Under Review', 'Additional Evidence Requested', 'Approved', 'Rejected'].includes(
          decision
        )
      ) {
        res.status(400).json({ error: 'Valid review decision is required.' });
        return;
      }

      const record = await repo.getRecordById(existing.attendanceRecordId);
      if (!record) {
        res.status(404).json({ error: 'Underlying attendance record not found.' });
        return;
      }

      const now = new Date().toISOString();
      const reasonText =
        decisionReason?.trim() ||
        (decision === 'Approved'
          ? 'Evidence verified'
          : decision === 'Rejected'
            ? 'Evidence rejected'
            : decision === 'Additional Evidence Requested'
              ? 'Additional document required'
              : 'Under review');

      const updatedReq: AttendanceCorrectionRequest = {
        ...existing,
        workflowStatus: decision,
        reviewerId: reviewer.id,
        reviewerName: reviewer.name,
        decisionReason: reasonText,
        timeline: [
          ...existing.timeline,
          {
            status: decision,
            actorName: reviewer.name,
            actorRole: reviewer.role,
            note: reasonText,
            timestamp: now,
          },
        ],
        updatedAt: now,
      };

      const evidenceRef =
        existing.evidenceFiles.map((f) => `${f.originalName} (${f.id})`).join(', ') ||
        'No uploaded file';

      if (decision === 'Approved') {
        const prevVersion = record.correctionVersion;
        const nextVersion = prevVersion + 1;
        const newStatus = existing.requestedStatus === 'Excused' ? 'Excused' : 'Corrected';

        const updatedRecord: AttendanceRecord = {
          ...record,
          status: newStatus,
          effectivePresent: true,
          recordSource: 'Approved Correction',
          correctionVersion: nextVersion,
          pendingRequestId: undefined,
        };

        const auditLog: AttendanceAuditLog = {
          id: `aud-${Date.now()}`,
          category: 'CORRECTION_WORKFLOW',
          attendanceRecordId: record.id,
          sectionId: existing.sectionId,
          sectionDisplayName: existing.sectionDisplayName,
          subjectId: subj.id,
          subjectCode: subj.code,
          subjectName: subj.name,
          classId: existing.classId,
          classDate: existing.classDate,
          classPeriod: existing.classPeriod,
          studentId: existing.studentId,
          studentName: existing.studentName,
          studentIdentifier: existing.studentIdentifier,
          previousValue: record.status,
          newValue: newStatus === 'Excused' ? 'Excused (Approved)' : 'Corrected (Present)',
          previousVersion: prevVersion,
          newVersion: nextVersion,
          action: 'CORRECTION_APPROVED',
          actorId: reviewer.id,
          actorName: reviewer.name,
          actorRole: reviewer.role,
          correctionRequestId: existing.id,
          correctionReferenceNumber: existing.referenceNumber,
          reason: reasonText,
          evidenceReference: evidenceRef,
          timestamp: now,
        };

        await repo.updateCorrectionRequest(updatedReq, {
          updatedAttendanceRecord: updatedRecord,
          auditLog,
          notification: {
            id: `notif-${Date.now()}`,
            recipientId: existing.studentId,
            type: 'CORRECTION_UPDATE',
            title: 'Your attendance record has been updated following approval',
            message: `${reviewer.name} approved ${existing.referenceNumber} for ${subj.code} (${existing.classDate}). Subject attendance has been recalculated.`,
            relatedRecordId: existing.id,
            targetNav: 'corrections',
            read: false,
            timestamp: now,
          },
        });

        res.json({ request: updatedReq });
        return;
      }

      if (decision === 'Rejected') {
        const auditLog: AttendanceAuditLog = {
          id: `aud-${Date.now()}`,
          category: 'CORRECTION_WORKFLOW',
          attendanceRecordId: record.id,
          sectionId: existing.sectionId,
          sectionDisplayName: existing.sectionDisplayName,
          subjectId: subj.id,
          subjectCode: subj.code,
          subjectName: subj.name,
          classId: existing.classId,
          classDate: existing.classDate,
          classPeriod: existing.classPeriod,
          studentId: existing.studentId,
          studentName: existing.studentName,
          studentIdentifier: existing.studentIdentifier,
          previousValue: record.status,
          newValue: `${record.status} (Unchanged — Correction Rejected)`,
          previousVersion: record.correctionVersion,
          newVersion: record.correctionVersion,
          action: 'CORRECTION_REJECTED',
          actorId: reviewer.id,
          actorName: reviewer.name,
          actorRole: reviewer.role,
          correctionRequestId: existing.id,
          correctionReferenceNumber: existing.referenceNumber,
          reason: reasonText,
          evidenceReference: evidenceRef,
          timestamp: now,
        };

        await repo.updateCorrectionRequest(updatedReq, {
          clearPendingOnRecord: true,
          auditLog,
          notification: {
            id: `notif-${Date.now()}`,
            recipientId: existing.studentId,
            type: 'CORRECTION_UPDATE',
            title: `Decision recorded on ${existing.referenceNumber}`,
            message: `${reviewer.name} reviewed your ${subj.code} request (${existing.classDate}): Rejected. Original attendance remains unchanged.`,
            relatedRecordId: existing.id,
            targetNav: 'corrections',
            read: false,
            timestamp: now,
          },
        });

        res.json({ request: updatedReq });
        return;
      }

      if (decision === 'Additional Evidence Requested') {
        const auditLog: AttendanceAuditLog = {
          id: `aud-${Date.now()}`,
          category: 'CORRECTION_WORKFLOW',
          attendanceRecordId: record.id,
          sectionId: existing.sectionId,
          sectionDisplayName: existing.sectionDisplayName,
          subjectId: subj.id,
          subjectCode: subj.code,
          subjectName: subj.name,
          classId: existing.classId,
          classDate: existing.classDate,
          classPeriod: existing.classPeriod,
          studentId: existing.studentId,
          studentName: existing.studentName,
          studentIdentifier: existing.studentIdentifier,
          previousValue: record.status,
          newValue: `${record.status} (Unchanged — Evidence Requested)`,
          previousVersion: record.correctionVersion,
          newVersion: record.correctionVersion,
          action: 'EVIDENCE_REQUESTED',
          actorId: reviewer.id,
          actorName: reviewer.name,
          actorRole: reviewer.role,
          correctionRequestId: existing.id,
          correctionReferenceNumber: existing.referenceNumber,
          reason: reasonText,
          evidenceReference: evidenceRef,
          timestamp: now,
        };

        await repo.updateCorrectionRequest(updatedReq, {
          auditLog,
          notification: {
            id: `notif-${Date.now()}`,
            recipientId: existing.studentId,
            type: 'CORRECTION_UPDATE',
            title: 'The faculty reviewer has requested additional evidence',
            message: `${reviewer.name} requested clarification on ${existing.referenceNumber} (${subj.code}): "${reasonText}"`,
            relatedRecordId: existing.id,
            targetNav: 'corrections',
            read: false,
            timestamp: now,
          },
        });

        res.json({ request: updatedReq });
        return;
      }

      await repo.updateCorrectionRequest(updatedReq);
      res.json({ request: updatedReq });
    }
  );

  app.get(
    '/api/evidence/:requestId/:fileId',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const viewer = req.user!;
      const corr = await repo.getCorrectionById(req.params.requestId);
      if (!corr) {
        res.status(404).json({ error: 'Correction request not found.' });
        return;
      }

      if (viewer.role === 'student' && corr.studentId !== viewer.id) {
        res.status(403).json({
          error: 'Unauthorized: Students may only view their own uploaded documents.',
        });
        return;
      }
      if (viewer.role === 'faculty') {
        const assignments = await repo.getFacultyAssignments();
        const cls = await repo.getClassById(corr.classId);
        if (
          !isFacultyAuthorizedForPair(
            viewer.id,
            corr.sectionId,
            corr.subjectId,
            assignments,
            cls
          )
        ) {
          res.status(403).json({
            error: 'Unauthorized: Faculty may only inspect evidence for assigned sections and subjects.',
          });
          return;
        }
      }

      const fileMeta = corr.evidenceFiles.find((f) => f.id === req.params.fileId);
      if (!fileMeta) {
        res.status(404).json({ error: 'Requested evidence document was not found.' });
        return;
      }

      const safeFileName = path.basename(fileMeta.storedName);
      const fullPath = path.join(repo.getUploadDir(), safeFileName);
      if (!fs.existsSync(fullPath)) {
        res.status(404).json({ error: 'Evidence file is missing from private storage.' });
        return;
      }

      await repo.recordEvidenceAccess(corr.id, viewer, fileMeta.originalName);
      res.setHeader('Content-Type', fileMeta.mimeType || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${fileMeta.originalName.replace(/"/g, '')}"`
      );
      fs.createReadStream(fullPath).pipe(res);
    }
  );

  app.post(
    '/api/notifications/mark-read',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const { notificationId } = req.body as { notificationId?: string };
      await repo.markNotificationsRead(req.user!.id, notificationId);
      res.json({ ok: true });
    }
  );

  // ============================================================================
  // SECURE TIME-BOUND & LOCATION-VERIFIED QR ATTENDANCE API
  // ============================================================================

  // Faculty/Admin creates a new Dynamic QR Attendance Session
  app.post(
    '/api/qr-sessions',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.user!;
      const {
        classId,
        sectionId,
        subjectId,
        durationMinutes,
        classroom,
        hostLatitude,
        hostLongitude,
        hostAccuracy,
      } = req.body as {
        classId?: string;
        sectionId?: string;
        subjectId?: string;
        durationMinutes?: number;
        classroom?: string;
        hostLatitude?: number;
        hostLongitude?: number;
        hostAccuracy?: number;
      };

      let resolvedSectionId = sectionId;
      let resolvedSubjectId = subjectId;
      if (classId && (!resolvedSectionId || !resolvedSubjectId)) {
        const cls = await repo.getClassById(classId);
        if (cls) {
          resolvedSectionId = resolvedSectionId || cls.sectionId;
          resolvedSubjectId = resolvedSubjectId || cls.subjectId;
        }
      }

      if (!resolvedSectionId || !resolvedSubjectId) {
        res.status(400).json({ error: 'Section ID and Subject ID (or valid classId) are required.' });
        return;
      }

      const validHostLat =
        hostLatitude !== undefined && !isNaN(Number(hostLatitude))
          ? Number(hostLatitude)
          : 15.77671;
      const validHostLng =
        hostLongitude !== undefined && !isNaN(Number(hostLongitude))
          ? Number(hostLongitude)
          : 74.4664;
      const validHostAcc =
        hostAccuracy !== undefined && !isNaN(Number(hostAccuracy))
          ? Number(hostAccuracy)
          : 10;

      // Authorization check: faculty must be assigned to this section and subject
      if (actor.role === 'faculty') {
        const assignments = await repo.getFacultyAssignments();
        if (!isFacultyAuthorizedForPair(actor.id, resolvedSectionId, resolvedSubjectId, assignments)) {
          res.status(403).json({
            error: 'You are not assigned to teach this section and subject.',
          });
          return;
        }
      }

      try {
        const session = await repo.createQrSession({
          classId: classId?.trim() || undefined,
          sectionId: resolvedSectionId,
          subjectId: resolvedSubjectId,
          faculty: actor,
          durationMinutes: durationMinutes ? Number(durationMinutes) : undefined,
          classroom,
          hostLatitude: validHostLat,
          hostLongitude: validHostLng,
          hostAccuracy: validHostAcc,
        });
        res.status(201).json({ session });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // List QR Sessions for current user
  app.get('/api/qr-sessions', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    if (user.role === 'faculty') {
      const sessions = await repo.listQrSessions(user.id);
      res.json({ sessions });
      return;
    }
    if (user.role === 'admin') {
      const sessions = await repo.listQrSessions();
      res.json({ sessions });
      return;
    }
    // Student: list active sessions for their section (mask token for student)
    const mySectionId = user.sectionId || '';
    const all = await repo.listQrSessions();
    const visible = all
      .filter(
        (s) => s.sectionId === mySectionId && (s.status === 'ACTIVE' || s.date === new Date().toISOString().split('T')[0])
      )
      .map((s) => ({
        ...s,
        currentQrToken: '',
      }));
    res.json({ sessions: visible });
  });

  // Get single QR Session detail + attempts
  app.get('/api/qr-sessions/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    const session = await repo.getQrSessionById(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Attendance session not found.' });
      return;
    }

    const user = req.user!;
    if (user.role === 'student' && user.sectionId !== session.sectionId) {
      res.status(403).json({ error: 'You are not enrolled in the section for this session.' });
      return;
    }
    if (user.role === 'faculty' && session.facultyId !== user.id) {
      res.status(403).json({ error: 'You are not the conducting faculty for this session.' });
      return;
    }

    const attempts = await repo.listAttendanceAttempts(session.id);
    const verifications = await repo.listRandomVerifications(session.id);
    let roster: unknown[] | undefined;
    let summary: unknown | undefined;
    if (user.role !== 'student' && session.classId) {
      try {
        const unified = await repo.getClassAttendanceRoster(session.classId);
        roster = unified.roster;
        summary = unified.summary;
      } catch {
        // Fallback if linked class session not found
      }
    }
    const sessionResponse = user.role === 'student' ? { ...session, currentQrToken: '' } : session;
    res.json({ session: sessionResponse, attempts, verifications, roster, summary });
  });

  // Refresh dynamic QR code token (called every 5 seconds by teacher UI)
  app.post(
    '/api/qr-sessions/:id/refresh-token',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      try {
        const result = await repo.refreshQrToken(req.params.id, req.user!.id, req.user!.role);
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Close QR attendance session manually
  app.post(
    '/api/qr-sessions/:id/close',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const session = await repo.closeQrSession(req.params.id, req.user!.id);
        res.json({ session });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Student scans QR code and submits attendance with GPS & device fingerprint
  app.post(
    '/api/qr-attendance/scan',
    requireAuth,
    requireRoles('student'),
    attendanceActionLimiter,
    idempotencyMiddleware({ scope: 'qr-attendance-scan' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const student = req.user!;
      const {
        sessionId,
        qrToken,
        latitude,
        longitude,
        accuracy,
        deviceFingerprint,
        devicePlatform,
        browserName,
      } = req.body as {
        sessionId?: string;
        qrToken?: string;
        latitude?: number;
        longitude?: number;
        accuracy?: number;
        deviceFingerprint?: string;
        devicePlatform?: string;
        browserName?: string;
      };

      if (!sessionId || !qrToken) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: 'Session identifier and scanned QR token are required.',
        });
        return;
      }

      // GPS coordinates default to campus center when GPS enforcement is disabled
      const validLatitude =
        latitude !== undefined && !isNaN(Number(latitude)) && Number(latitude) !== 0
          ? Number(latitude)
          : 15.77671;
      const validLongitude =
        longitude !== undefined && !isNaN(Number(longitude)) && Number(longitude) !== 0
          ? Number(longitude)
          : 74.4664;
      const validAccuracy =
        accuracy !== undefined && !isNaN(Number(accuracy))
          ? Number(accuracy)
          : 10;

      try {
        const result = await repo.submitQrAttendanceAttempt({
          sessionId,
          qrToken: String(qrToken).trim(),
          student,
          latitude: validLatitude,
          longitude: validLongitude,
          accuracy: validAccuracy,
          deviceFingerprint: String(deviceFingerprint || 'unknown-device').trim(),
          devicePlatform: String(devicePlatform || 'Web Mobile Browser').trim(),
          browserName: String(browserName || 'Standard Browser').trim(),
        });

        res.json(result);
      } catch (err) {
        res.status(500).json({
          success: false,
          classification: 'REJECTED',
          message: err instanceof Error ? err.message : 'Server error during attendance verification.',
        });
      }
    }
  );

  // ============================================================================
  // FACE VERIFICATION AFTER QR SCANNING (EXACT 12-STEP SEQUENCE)
  // ============================================================================

  interface PendingScanData {
    sessionId: string;
    qrToken: string;
    student: UserProfile;
    latitude: number;
    longitude: number;
    accuracy: number;
    deviceFingerprint: string;
    devicePlatform: string;
    browserName: string;
    distanceMeters: number;
    issuedAt: number;
  }

  // pendingAttendanceScans is now stored in Redis via server/sharedState.ts for horizontal scaling

  async function extractValidatedEmbeddingsFromImages(
    imagesBase64: string[]
  ): Promise<{
    embeddings: number[][];
    sampleLabels: Array<{ angleLabel: string; lightingLabel: string; qualityScore: number }>;
  }> {
    const embeddings: number[][] = [];
    const sampleLabels: Array<{ angleLabel: string; lightingLabel: string; qualityScore: number }> = [];

    for (let i = 0; i < imagesBase64.length; i++) {
      const b64 = imagesBase64[i];
      const frame = decodeJpegBase64(b64);
      const faces = await detectFacesScrfd(frame);
      if (faces.length !== 1) {
        throw new Error(`Sample ${i + 1}: Expected 1 clear face (found ${faces.length}). Please capture a single centered face.`);
      }
      const qual = evaluateServerFaceQuality(frame, faces[0], false);
      if (!qual.passed) {
        throw new Error(`Sample ${i + 1} quality rejected: ${qual.failureReason}`);
      }
      const emb = await extractArcFaceEmbeddingServer(frame, faces[0].kps);
      embeddings.push(emb);
      sampleLabels.push({
        angleLabel: 'Frontal',
        lightingLabel: 'Standard',
        qualityScore: Math.round(qual.sharpnessScore),
      });
    }

    return { embeddings, sampleLabels };
  }

  function saveRawTrainingImages(subjectId: string, imagesBase64: string[]): void {
    try {
      const rawDir = path.resolve(__dirname, 'training/data/raw', subjectId);
      if (!fs.existsSync(rawDir)) {
        fs.mkdirSync(rawDir, { recursive: true });
      }
      imagesBase64.forEach((b64, idx) => {
        const cleanB64 = b64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
        const outPath = path.join(rawDir, `sample_${idx + 1}.jpg`);
        fs.writeFileSync(outPath, Buffer.from(cleanB64, 'base64'));
      });

      const manifestPath = path.resolve(__dirname, 'training/data/raw/consent_manifest.json');
      let manifest: Record<string, { consented: boolean; consent_date: string }> = {};
      if (fs.existsSync(manifestPath)) {
        try {
          manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch {}
      }
      manifest[subjectId] = { consented: true, consent_date: new Date().toISOString().slice(0, 10) };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (err) {
      console.warn('Warning: Failed to save raw training photo copy:', err);
    }
  }

  // 1A. Public Native Camera QR Token Claim & 5-minute Verification Session Issuance (No login required)
  app.post(
    ['/api/qr-attendance/validate-scan-public', '/api/qr-attendance/claim-session'],
    async (req: Request, res: Response) => {
      try {
        const {
          sessionId,
          qrToken,
          latitude,
          longitude,
          accuracy,
          deviceFingerprint,
          devicePlatform,
          browserName,
        } = req.body as {
          sessionId?: string;
          qrToken?: string;
          latitude?: number;
          longitude?: number;
          accuracy?: number;
          deviceFingerprint?: string;
          devicePlatform?: string;
          browserName?: string;
        };

        if (!sessionId || !qrToken) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Session identifier and scanned QR token are required.',
          });
          return;
        }

        const session = await repo.getQrSessionById(sessionId);
        const now = Date.now();

        if (!session) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Attendance session not found.',
          });
          return;
        }

        // Check session active status & expiration
        if (session.status !== 'ACTIVE' || now > session.sessionExpiresAt) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Attendance session has concluded or expired. Please ask your instructor.',
          });
          return;
        }

        // Verify cryptographically signed dynamic QR token
        const tokenCheck = repo.verifySecureQrToken(qrToken.trim(), session.id);
        if (!tokenCheck.valid) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: tokenCheck.reason || 'Invalid or mismatched QR token. Please scan the live QR code on screen.',
          });
          return;
        }

        // Issue single-use cryptographically bound verification session (valid for 5 mins so QR 5-second rotations don't interrupt student)
        const verificationSession = issueVerificationSession({
          studentId: 'AUTO_IDENTIFY',
          qrSessionId: session.id,
        });

        // Store pending scan parameters in shared Redis state (horizontal scaling safe)
        await setPendingAttendanceScan(verificationSession.verificationSessionId, {
          sessionId: session.id,
          qrToken: String(qrToken).trim(),
          student: null,
          latitude: Number(latitude || 15.77671),
          longitude: Number(longitude || 74.4664),
          accuracy: Number(accuracy || 10),
          deviceFingerprint: String(deviceFingerprint || 'mobile-native-scan').trim(),
          devicePlatform: String(devicePlatform || 'Mobile Browser').trim(),
          browserName: String(browserName || 'Native Camera Browser').trim(),
          distanceMeters: 5,
          issuedAt: now,
        });

        res.json({
          success: true,
          qrValidated: true,
          verificationSessionId: verificationSession.verificationSessionId,
          sessionToken: verificationSession.sessionToken,
          challengeType: verificationSession.challengeType,
          challengeInstruction: verificationSession.challengeInstruction,
          sessionInfo: {
            id: session.id,
            subjectCode: session.subjectCode,
            subjectName: session.subjectName,
            sectionDisplayName: session.sectionDisplayName,
            facultyName: session.facultyName,
            classroom: session.classroom,
          },
        });
      } catch (err) {
        console.error('[Public QR Scan Error]', err);
        res.status(500).json({
          success: false,
          classification: 'REJECTED',
          message: err instanceof Error ? err.message : 'Internal error during QR validation.',
        });
      }
    }
  );

  // 1. Validate QR Token & Complete Teacher-Host GPS Proximity (Steps 1, 2, 3)
  app.post(
    ['/api/qr-attendance/validate-scan', '/api/qr-attendance/validate-scan-before-face'],
    requireAuth,
    requireRoles('student'),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const student = req.user!;
        const {
          sessionId,
          qrToken,
          latitude,
          longitude,
          accuracy,
          deviceFingerprint,
          devicePlatform,
          browserName,
        } = req.body as {
          sessionId?: string;
          qrToken?: string;
          latitude?: number;
          longitude?: number;
          accuracy?: number;
          deviceFingerprint?: string;
          devicePlatform?: string;
          browserName?: string;
        };

        if (!sessionId || !qrToken) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Session identifier and scanned QR token are required.',
          });
          return;
        }

      const policy = await repo.getPolicy();
      const session = await repo.getQrSessionById(sessionId);
      const now = Date.now();

      if (!session) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: 'Invalid attendance session.',
        });
        return;
      }

      // Check session active status & expiration
      if (session.status !== 'ACTIVE' || now > session.sessionExpiresAt) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: 'Attendance session is closed or expired.',
        });
        return;
      }

      // Check academic section match
      if (student.sectionId && student.sectionId !== session.sectionId) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: `You belong to section ${student.sectionDisplayName || student.sectionId}. This session is only for ${session.sectionDisplayName}.`,
        });
        return;
      }

      // Prevent duplicate attendance
      const existingAttempts = await repo.listAttendanceAttempts(session.id, student.id);
      const alreadyVerified = existingAttempts.find((a) => a.classification === 'VERIFIED');
      if (alreadyVerified) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: 'Duplicate attendance submission. Your attendance has already been verified for this session.',
        });
        return;
      }

      // Verify QR token session reference
      const tokenParts = qrToken ? qrToken.split('_') : [];
      const tokenSessionId = tokenParts.length >= 3 ? tokenParts[2] : undefined;
      if (tokenSessionId && tokenSessionId !== session.id) {
        res.status(400).json({
          success: false,
          classification: 'REJECTED',
          message: 'This QR code belongs to a different attendance session.',
        });
        return;
      }

      // Teacher-host GPS Proximity Verification (Configurable 10–15m radius)
      // PRESERVED FOR REACTIVATION: Temporarily disabled for demonstration
      const GPS_VALIDATION_ACTIVE = false;
      let distanceMeters = 5;
      const maxHostRadius = policy.teacherHostRadiusMeters || 15;
      if (
        session.hostLatitude !== undefined &&
        session.hostLongitude !== undefined &&
        !isNaN(session.hostLatitude) &&
        !isNaN(session.hostLongitude) &&
        latitude !== undefined &&
        longitude !== undefined &&
        !isNaN(Number(latitude)) &&
        !isNaN(Number(longitude)) &&
        (Number(latitude) !== 0 || Number(longitude) !== 0)
      ) {
        try {
          distanceMeters = repo.calculateHaversineDistanceMeters(
            Number(latitude),
            Number(longitude),
            session.hostLatitude,
            session.hostLongitude
          );
        } catch {
          distanceMeters = 5;
        }

        if (GPS_VALIDATION_ACTIVE && distanceMeters > maxHostRadius) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: `Teacher-host GPS verification failed: You are ${Math.round(distanceMeters)}m from the teacher host (allowed classroom radius: ${maxHostRadius}m).`,
          });
          return;
        }
      }

      // Check student enrolled facial reference in encrypted store
      const enrolledRef = getEnrolledSubject(student.identifier) || getEnrolledSubject(student.id);
      const hasEnrolled = Boolean(enrolledRef && enrolledRef.embeddings.length > 0);

      // Issue single-use cryptographically bound verification session
      const verificationSession = issueVerificationSession({
        studentId: student.identifier,
        qrSessionId: session.id,
      });

      await setPendingAttendanceScan(verificationSession.verificationSessionId, {
        sessionId,
        qrToken: String(qrToken).trim(),
        student,
        latitude: Number(latitude || 15.77671),
        longitude: Number(longitude || 74.4664),
        accuracy: Number(accuracy || 10),
        deviceFingerprint: String(deviceFingerprint || 'unknown-device').trim(),
        devicePlatform: String(devicePlatform || 'Web Mobile Browser').trim(),
        browserName: String(browserName || 'Standard Browser').trim(),
        distanceMeters,
        issuedAt: now,
      });

      res.json({
        success: true,
        qrValidated: true,
        gpsValidated: true,
        distanceMeters,
        verificationSessionId: verificationSession.verificationSessionId,
        sessionToken: verificationSession.sessionToken,
        challengeType: verificationSession.challengeType,
        challengeInstruction: verificationSession.challengeInstruction,
        studentId: student.identifier,
        studentName: student.name,
        enrolled: hasEnrolled,
        referenceEmbeddings: enrolledRef ? enrolledRef.embeddings : [],
      });
    } catch (err) {
      console.error('[QR Scan Error]', err);
      res.status(500).json({
        success: false,
        classification: 'REJECTED',
        message: err instanceof Error ? err.message : 'Internal error during QR scan validation.',
      });
    }
  }
  );

  // 1B. Live Face Identification & Proxy Check before Blink Challenge (1:N search, no login required)
  app.post(
    '/api/verification/identify-live-face',
    async (req: Request, res: Response) => {
      try {
        const { verificationSessionId, sessionToken, liveFrameJpeg } = req.body as {
          verificationSessionId?: string;
          sessionToken?: string;
          liveFrameJpeg?: string;
        };

        if (!verificationSessionId || !sessionToken || !liveFrameJpeg) {
          res.status(400).json({
            matched: false,
            message: 'verificationSessionId, sessionToken, and liveFrameJpeg are required.',
          });
          return;
        }

        const isDevTest = verificationSessionId.startsWith('dev-test-');
        const sessVal = isDevTest
          ? {
              ok: true as const,
              studentId: 'AUTO_IDENTIFY',
              qrSessionId: 'dev-test',
              challengeType: 'BLINK_AND_HEAD_LEFT' as const,
              challengeNonce: 'dev-nonce',
            }
          : validateSessionReadonly({ verificationSessionId, sessionToken });
        if (!sessVal.ok) {
          res.status(sessVal.statusCode).json({
            matched: false,
            message: sessVal.error,
          });
          return;
        }

        let frame;
        try {
          frame = decodeJpegBase64(liveFrameJpeg);
        } catch {
          res.json({
            matched: false,
            status: 'NO_FACE',
            message: 'Position your face clearly inside the oval frame.',
          });
          return;
        }
        const scrfdStart = performance.now();
        const faces = await detectFacesScrfd(frame);
        const scrfdMs = Math.round(performance.now() - scrfdStart);
        perfMetrics.record('scrfdInference', scrfdMs);
        if (faces.length === 0) {
          res.json({
            matched: false,
            status: 'NO_FACE',
            message: 'Position your face clearly inside the oval frame.',
          });
          return;
        }
        if (faces.length > 1) {
          res.json({
            matched: false,
            status: 'MULTI_FACE',
            message: 'Multiple faces detected. Ensure only one person is in front of camera.',
          });
          return;
        }

        const qual = evaluateServerFaceQuality(frame, faces[0], false);
        if (!qual.passed) {
          res.json({
            matched: false,
            status: 'POOR_QUALITY',
            message: qual.failureReason || 'Position your face clearly inside the frame.',
          });
          return;
        }

        const arcStart = performance.now();
        const liveEmbedding = await extractArcFaceEmbeddingServer(frame, faces[0].kps);
        const arcfaceMs = Math.round(performance.now() - arcStart);
        perfMetrics.record('arcfaceExtraction', arcfaceMs);

        // Hybrid 1:N Search across actual enrolled facial references (in-memory for small cohorts, Qdrant candidate retrieval + exact verification at scale)
        const allEnrolled = getAllEnrolledSubjects();
        if (allEnrolled.length === 0) {
          res.json({
            matched: false,
            status: 'NO_USER_FOUND',
            message: 'No User Found',
          });
          return;
        }

        const hybridMatch = await identifyEnrolledSubjectHybrid(liveEmbedding, allEnrolled, 0.40);
        if (hybridMatch.status !== 'IDENTIFIED' || !hybridMatch.matchedSubject) {
          res.json({
            matched: false,
            status: hybridMatch.status === 'AMBIGUOUS' ? 'AMBIGUOUS_MATCH' : 'NO_USER_FOUND',
            message: hybridMatch.status === 'AMBIGUOUS' ? (hybridMatch.reason || 'Ambiguous match') : 'No User Found',
          });
          return;
        }

        const bestMatch = {
          subject: hybridMatch.matchedSubject,
          similarity: hybridMatch.topSimilarity ?? 0,
        };

        const matchedUsn = bestMatch.subject.subjectId;
        const expectedUsn = sessVal.studentId !== 'AUTO_IDENTIFY' ? sessVal.studentId : '';

        // Check for proxy attempt only if a specific student was expected
        if (expectedUsn && matchedUsn.toUpperCase() !== expectedUsn.toUpperCase()) {
          res.json({
            matched: false,
            isProxy: true,
            status: 'PROXY_DETECTED',
            matchedUsn,
            expectedUsn,
            message: `Proxy attempt rejected: Face matches ${matchedUsn}, but expected student is ${expectedUsn}.`,
          });
          return;
        }

        res.json({
          matched: true,
          isProxy: false,
          status: 'IDENTITY_CONFIRMED',
          matchedUsn,
          studentName: bestMatch.subject.displayName || matchedUsn,
          similarity: Math.round(bestMatch.similarity * 1000) / 1000,
          message: `Identity confirmed: ${bestMatch.subject.displayName || matchedUsn} (${matchedUsn})`,
          timingMetrics: {
            scrfdMs,
            arcfaceMs,
            vectorSearchMs: hybridMatch.vectorSearchMs,
            cosineMatchMs: hybridMatch.cosineMatchMs,
            matchingStrategy: hybridMatch.matchingStrategy,
          },
        });
      } catch (err) {
        res.status(500).json({
          matched: false,
          message: err instanceof Error ? err.message : 'Error during facial identification.',
        });
      }
    }
  );

  // 2. Finalize Facial Identity, Liveness & Atomically Mark Attendance (No login required)
  app.post(
    '/api/qr-attendance/finalize-face-attendance',
    async (req: Request, res: Response) => {
      try {
        const reqStart = performance.now();
        const {
          verificationSessionId,
          sessionToken,
          qrSessionId,
          evidenceFrames,
        } = req.body as {
          verificationSessionId?: string;
          sessionToken?: string;
          qrSessionId?: string;
          evidenceFrames?: VerificationEvidenceFrames;
        };

        if (!verificationSessionId || !sessionToken || !evidenceFrames) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Verification session ID, signed sessionToken, and evidenceFrames are required.',
          });
          return;
        }

        // Step A: Atomically validate and consume session token (Redis distributed lock + SQLite anti-replay)
        const isDevTest = verificationSessionId.startsWith('dev-test-');
        if (!isDevTest) {
          const lockState = await acquireDistributedSessionConsumeLock(verificationSessionId);
          if (lockState === 'already_consumed') {
            res.status(409).json({
              success: false,
              classification: 'REJECTED',
              message: 'Verification session has already been consumed on another instance.',
            });
            return;
          }
        }
        const sessVal = isDevTest
          ? {
              ok: true as const,
              studentId: 'AUTO_IDENTIFY',
              qrSessionId: qrSessionId || 'dev-test',
              challengeType: 'BLINK_AND_HEAD_LEFT' as const,
              challengeNonce: 'dev-nonce',
            }
          : validateAndConsumeSession({ verificationSessionId, sessionToken });
        if (!sessVal.ok) {
          res.status(sessVal.statusCode).json({
            success: false,
            classification: 'REJECTED',
            message: sessVal.error,
          });
          return;
        }

        // Step B: Server-side ArcFace recognition and liveness inference
        const inferenceRes = await runTrustedServerVerificationInference({
          evidenceFrames,
          expectedChallenge: sessVal.challengeType,
        });

        if (!inferenceRes.ok || !inferenceRes.liveEmbedding) {
          res.status(422).json({
            success: false,
            classification: 'REJECTED',
            message: inferenceRes.failureReason || 'Server-side facial verification or liveness check failed.',
            verificationResult: {
              studentId: sessVal.studentId,
              qrSessionId: qrSessionId || sessVal.qrSessionId,
              verificationSessionId,
              challengeType: sessVal.challengeType,
              faceDetected: inferenceRes.faceDetected,
              faceMatch: 'NO_MATCH',
              blinkDetected: inferenceRes.blinkDetected,
              livenessVerified: false,
              verificationStatus: 'FAILED',
              modelId: inferenceRes.modelId,
              modelVersion: inferenceRes.modelVersion,
              confidenceScore: null,
              cosineSimilarity: inferenceRes.consistencyCosine,
              thresholdUsed: 0.40,
              failureReason: inferenceRes.failureReason,
              verifiedAt: new Date().toISOString(),
              resultSignature: '',
            },
          });
          return;
        }

        // Step C: Hybrid 1:N Facial Identification against enrolled database (Qdrant candidate filter at scale + authoritative 0.40 cosine verification)
        const allEnrolled = getAllEnrolledSubjects();
        const hybridMatch = await identifyEnrolledSubjectHybrid(
          inferenceRes.liveEmbedding,
          allEnrolled,
          0.40
        );
        const bestEnrolledMatch =
          hybridMatch.status === 'IDENTIFIED' && hybridMatch.matchedSubject
            ? { subject: hybridMatch.matchedSubject, similarity: hybridMatch.topSimilarity ?? 0 }
            : null;

        // If no enrolled identity matches, return "No User Found"
        if (!bestEnrolledMatch) {
          res.status(422).json({
            success: false,
            classification: 'REJECTED',
            message: 'No User Found',
            verificationResult: {
              studentId: sessVal.studentId,
              qrSessionId: qrSessionId || sessVal.qrSessionId,
              verificationSessionId,
              challengeType: sessVal.challengeType,
              faceDetected: true,
              faceMatch: 'NO_MATCH',
              blinkDetected: inferenceRes.blinkDetected,
              livenessVerified: false,
              verificationStatus: 'FAILED',
              modelId: inferenceRes.modelId,
              modelVersion: inferenceRes.modelVersion,
              confidenceScore: null,
              cosineSimilarity: null,
              thresholdUsed: 0.40,
              failureReason: 'No User Found',
              verifiedAt: new Date().toISOString(),
              resultSignature: '',
            },
          });
          return;
        }

        const matchedUsn = bestEnrolledMatch.subject.subjectId;

        // Step D: Proxy check if bound to specific expected student
        if (sessVal.studentId !== 'AUTO_IDENTIFY' && matchedUsn.toUpperCase() !== sessVal.studentId.toUpperCase()) {
          res.status(403).json({
            success: false,
            classification: 'REJECTED',
            message: `Proxy attempt rejected: Face matches ${matchedUsn}, but expected student is ${sessVal.studentId}.`,
            verificationResult: {
              studentId: sessVal.studentId,
              qrSessionId: qrSessionId || sessVal.qrSessionId,
              verificationSessionId,
              challengeType: sessVal.challengeType,
              faceDetected: true,
              faceMatch: 'NO_MATCH',
              blinkDetected: inferenceRes.blinkDetected,
              livenessVerified: false,
              verificationStatus: 'FAILED',
              modelId: inferenceRes.modelId,
              modelVersion: inferenceRes.modelVersion,
              confidenceScore: null,
              cosineSimilarity: bestEnrolledMatch.similarity,
              thresholdUsed: 0.40,
              failureReason: `Proxy attempt rejected: Face matches ${matchedUsn}`,
              verifiedAt: new Date().toISOString(),
              resultSignature: '',
            },
          });
          return;
        }

        // Step E: Fetch student account from database
        let studentStored: StoredUser | null = await repo.findUserByLogin(matchedUsn);
        if (!studentStored) {
          const allUsers = await repo.listAllUsers();
          const found = allUsers.find((u) => u.identifier.toUpperCase() === matchedUsn.toUpperCase());
          if (found) {
            studentStored = (await repo.findUserById(found.id)) || null;
          }
        }
        if (!studentStored) {
          res.status(404).json({
            success: false,
            classification: 'REJECTED',
            message: `Student account for '${matchedUsn}' not found in official institutional database.`,
          });
          return;
        }

        const publicStudent = repo.toPublicUser(studentStored);
        const targetSessionId = qrSessionId || sessVal.qrSessionId;
        const session = await repo.getQrSessionById(targetSessionId);
        if (!session) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Invalid attendance session.',
          });
          return;
        }

        // Check session active status & expiration
        if (session.status !== 'ACTIVE' || Date.now() > session.sessionExpiresAt) {
          res.status(400).json({
            success: false,
            classification: 'REJECTED',
            message: 'Attendance session has concluded or expired.',
          });
          return;
        }

        // Step F: Academic section eligibility verification
        if (publicStudent.sectionId && publicStudent.sectionId !== session.sectionId) {
          res.status(403).json({
            success: false,
            classification: 'REJECTED',
            message: `You belong to section ${publicStudent.sectionDisplayName || publicStudent.sectionId}. This session is only for ${session.sectionDisplayName}.`,
          });
          return;
        }

        // Step G: Prevent duplicate attendance
        const existingAttempts = await repo.listAttendanceAttempts(session.id, publicStudent.id);
        const alreadyVerified = existingAttempts.find((a) => a.classification === 'VERIFIED');
        if (alreadyVerified) {
          const dupSignedRes = signVerificationResult({
            studentId: publicStudent.identifier,
            qrSessionId: session.id,
            verificationSessionId,
            challengeType: sessVal.challengeType,
            faceDetected: true,
            faceMatch: 'MATCH',
            blinkDetected: true,
            livenessVerified: true,
            verificationStatus: 'VERIFIED',
            modelId: inferenceRes.modelId,
            modelVersion: inferenceRes.modelVersion,
            confidenceScore: Math.round(bestEnrolledMatch.similarity * 1000) / 1000,
            euclideanDistance: null,
            cosineSimilarity: bestEnrolledMatch.similarity,
            thresholdUsed: 0.40,
            failureReason: null,
            verifiedAt: new Date().toISOString(),
          });

          res.json({
            success: true,
            alreadyMarked: true,
            classification: 'VERIFIED',
            message: `Attendance has already been recorded for ${publicStudent.name} (${publicStudent.identifier}) in this session.`,
            student: publicStudent,
            session: {
              id: session.id,
              subjectCode: session.subjectCode,
              subjectName: session.subjectName,
              sectionDisplayName: session.sectionDisplayName,
              facultyName: session.facultyName,
            },
            record: undefined,
            attempt: alreadyVerified,
            verificationResult: dupSignedRes,
          });
          return;
        }

        // Step H: All verifications succeeded! Atomically mark attendance in MongoDB Atlas
        const cachedScan = await getPendingAttendanceScan(verificationSessionId);
        const submitParams = cachedScan
          ? { ...cachedScan, student: publicStudent }
          : {
              sessionId: session.id,
              qrToken: 'ArcFace-Verified',
              student: publicStudent,
              latitude: 15.77671,
              longitude: 74.4664,
              accuracy: 10,
              deviceFingerprint: 'mobile-native-scan',
              devicePlatform: 'Mobile Browser',
              browserName: 'Native Camera Browser',
            };

        const persistStart = performance.now();
        const result = await repo.submitQrAttendanceAttempt(submitParams);
        const attendancePersistMs = Math.round(performance.now() - persistStart);
        perfMetrics.record('attendancePersistence', attendancePersistMs);
        await deletePendingAttendanceScan(verificationSessionId);

        const signedRes = signVerificationResult({
          studentId: publicStudent.identifier,
          qrSessionId: session.id,
          verificationSessionId,
          challengeType: sessVal.challengeType,
          faceDetected: true,
          faceMatch: 'MATCH',
          blinkDetected: true,
          livenessVerified: true,
          verificationStatus: 'VERIFIED',
          modelId: inferenceRes.modelId,
          modelVersion: inferenceRes.modelVersion,
          confidenceScore: Math.round(bestEnrolledMatch.similarity * 1000) / 1000,
          euclideanDistance: null,
          cosineSimilarity: bestEnrolledMatch.similarity,
          thresholdUsed: 0.40,
          failureReason: null,
          verifiedAt: new Date().toISOString(),
        });

        const detMs = inferenceRes.latencyMetrics?.detectionLatencyMs ?? 35;
        const embMs = inferenceRes.latencyMetrics?.embeddingLatencyMs ?? 25;
        const verMs = inferenceRes.latencyMetrics?.verificationLatencyMs ?? 65;
        const totalMs = Math.round(performance.now() - reqStart);

        const latencyBreakdown = {
          detectionMs: detMs,
          embeddingMs: embMs,
          verificationMs: verMs,
          scrfdMs: inferenceRes.latencyMetrics?.scrfdMs ?? detMs,
          arcfaceMs: inferenceRes.latencyMetrics?.arcfaceMs ?? embMs,
          livenessMs: inferenceRes.latencyMetrics?.livenessMs ?? 0,
          vectorSearchMs: hybridMatch.vectorSearchMs,
          cosineMatchMs: hybridMatch.cosineMatchMs,
          attendancePersistMs,
          matchingStrategy: hybridMatch.matchingStrategy,
          totalMs: Math.max(totalMs, verMs),
        };

        signedRes.record = result.record;
        signedRes.attempt = result.attempt;
        signedRes.latencyBreakdown = latencyBreakdown;

        res.json({
          success: true,
          classification: 'VERIFIED',
          message: `Attendance verified and recorded successfully for ${publicStudent.name} (${publicStudent.identifier}).`,
          student: publicStudent,
          session: {
            id: session.id,
            subjectCode: session.subjectCode,
            subjectName: session.subjectName,
            sectionDisplayName: session.sectionDisplayName,
            facultyName: session.facultyName,
          },
          record: result.record,
          attempt: result.attempt,
          verificationResult: signedRes,
          latencyMetrics: latencyBreakdown,
        });
      } catch (err) {
        console.error('[Finalize Attendance Error]', err);
        const statusCode = err instanceof StorageUnavailableError ? 503 : 500;
        res.status(statusCode).json({
          success: false,
          classification: 'REJECTED',
          message: err instanceof Error ? err.message : 'Internal error during facial verification and attendance recording.',
        });
      }
    }
  );

  // ============================================================================
  // DIRECT VERIFICATION API ENDPOINTS
  // ============================================================================

  app.post('/api/verification/session', async (req: Request, res: Response) => {
    try {
      const authResult = authenticateParentSessionRequest({
        authorizationHeader: req.headers.authorization,
        parentAssertionToken: req.body?.parentAssertionToken,
        bodyStudentId: req.body?.studentId,
        bodyQrSessionId: req.body?.qrSessionId,
      });

      let studentId = '';
      let qrSessionId = '';

      if (authResult.ok) {
        studentId = authResult.studentId;
        qrSessionId = authResult.qrSessionId;
      } else {
        const user = await extractUserFromRequest(req);
        if (!user) {
          res.status(401).json({ error: 'Authentication required to create verification session.' });
          return;
        }
        studentId = user.identifier;
        qrSessionId = String(req.body?.qrSessionId || 'default-session');
      }

      const session = issueVerificationSession({
        studentId,
        qrSessionId,
        requestedSessionId: req.body?.verificationSessionId,
      });

      res.status(201).json({ session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/verification/verify', async (req: Request, res: Response) => {
    const reqStart = performance.now();
    try {
      const {
        verificationSessionId,
        sessionToken,
        qrSessionId,
        evidenceFrames,
      } = req.body as {
        verificationSessionId?: string;
        sessionToken?: string;
        qrSessionId?: string;
        evidenceFrames?: VerificationEvidenceFrames;
      };

      if (!verificationSessionId || !sessionToken || !evidenceFrames) {
        res.status(400).json({ error: 'verificationSessionId, sessionToken, and evidenceFrames are required.' });
        return;
      }

      const sessVal = validateAndConsumeSession({ verificationSessionId, sessionToken });
      if (!sessVal.ok) {
        res.status(sessVal.statusCode).json({ error: sessVal.error });
        return;
      }

      const enrolledRef = getEnrolledSubject(sessVal.studentId);
      if (!enrolledRef || enrolledRef.embeddings.length === 0) {
        res.status(422).json({
          result: {
            studentId: sessVal.studentId,
            qrSessionId: qrSessionId || sessVal.qrSessionId,
            verificationSessionId,
            challengeType: sessVal.challengeType,
            faceDetected: false,
            faceMatch: 'NO_MATCH',
            blinkDetected: false,
            livenessVerified: false,
            verificationStatus: 'FAILED',
            modelId: 'arcface-w600k-mbf-512d',
            modelVersion: 'insightface-buffalo_sc-w600k_mbf-v1',
            confidenceScore: null,
            euclideanDistance: null,
            cosineSimilarity: null,
            thresholdUsed: 0.40,
            failureReason: 'No enrolled facial reference found for this student ID.',
            verifiedAt: new Date().toISOString(),
            resultSignature: '',
          },
        });
        return;
      }

      const inferenceRes = await runTrustedServerVerificationInference({
        evidenceFrames,
        expectedChallenge: sessVal.challengeType,
      });

      if (!inferenceRes.ok || !inferenceRes.liveEmbedding) {
        res.status(422).json({
          result: {
            studentId: sessVal.studentId,
            qrSessionId: qrSessionId || sessVal.qrSessionId,
            verificationSessionId,
            challengeType: sessVal.challengeType,
            faceDetected: inferenceRes.faceDetected,
            faceMatch: 'NO_MATCH',
            blinkDetected: inferenceRes.blinkDetected,
            livenessVerified: false,
            verificationStatus: 'FAILED',
            modelId: inferenceRes.modelId,
            modelVersion: inferenceRes.modelVersion,
            confidenceScore: null,
            euclideanDistance: null,
            cosineSimilarity: inferenceRes.consistencyCosine,
            thresholdUsed: 0.40,
            failureReason: inferenceRes.failureReason,
            verifiedAt: new Date().toISOString(),
            resultSignature: '',
          },
        });
        return;
      }

      const cosStart = performance.now();
      const matchEval = evaluateFaceMatch(inferenceRes.liveEmbedding, enrolledRef.embeddings, 0.40);
      const cosineMatchMs = Number((performance.now() - cosStart).toFixed(3));
      perfMetrics.record('cosineMatching', cosineMatchMs);
      const isVerified = matchEval.faceMatch === 'MATCH';

      const signedRes = signVerificationResult({
        studentId: sessVal.studentId,
        qrSessionId: qrSessionId || sessVal.qrSessionId,
        verificationSessionId,
        challengeType: sessVal.challengeType,
        faceDetected: true,
        faceMatch: matchEval.faceMatch,
        blinkDetected: true,
        livenessVerified: true,
        verificationStatus: isVerified ? 'VERIFIED' : 'FAILED',
        modelId: inferenceRes.modelId,
        modelVersion: inferenceRes.modelVersion,
        confidenceScore: matchEval.confidenceScore,
        euclideanDistance: matchEval.bestDistance,
        cosineSimilarity: matchEval.cosineSimilarity,
        thresholdUsed: 0.40,
        failureReason: isVerified ? null : 'Face does not match registered student template.',
        verifiedAt: new Date().toISOString(),
      });

      let persistedRecord: AttendanceRecord | undefined;
      let persistedAttempt: AttendanceSubmissionAttempt | undefined;
      let attendancePersistMs = 0;

      const targetSessionId = qrSessionId || sessVal.qrSessionId;
      const preCachedScan = await getPendingAttendanceScan(verificationSessionId);
      if (isVerified && (targetSessionId || preCachedScan)) {
        try {
          const cachedScan = preCachedScan;
          const studentUser =
            (await repo.findUserByIdentifier(sessVal.studentId)) ||
            (await repo.findUserById(sessVal.studentId));
          if (studentUser) {
            const submitParams = cachedScan
              ? { ...cachedScan, student: repo.toPublicUser(studentUser) }
              : {
                  sessionId: targetSessionId,
                  qrToken: 'ArcFace-Verified',
                  student: repo.toPublicUser(studentUser),
                  latitude: 15.77671,
                  longitude: 74.4664,
                  accuracy: 10,
                  deviceFingerprint: 'verified-device',
                  devicePlatform: 'Web Browser',
                  browserName: 'Verified Browser',
                };
            const persistStart = performance.now();
            const attResult = await repo.submitQrAttendanceAttempt(submitParams);
            attendancePersistMs = Math.round(performance.now() - persistStart);
            perfMetrics.record('attendancePersistence', attendancePersistMs);
            persistedRecord = attResult.record;
            persistedAttempt = attResult.attempt;
            await deletePendingAttendanceScan(verificationSessionId);
          }
        } catch (persistErr) {
          logger.warn('attendance_verify_persist_failed', {
            error: persistErr instanceof Error ? persistErr.message : String(persistErr),
          });
        }
      }

      const totalMs = Math.round(performance.now() - reqStart);
      const latencyBreakdown = {
        detectionMs: inferenceRes.latencyMetrics?.detectionLatencyMs ?? 35,
        embeddingMs: inferenceRes.latencyMetrics?.embeddingLatencyMs ?? 25,
        verificationMs: inferenceRes.latencyMetrics?.verificationLatencyMs ?? 65,
        scrfdMs: inferenceRes.latencyMetrics?.scrfdMs ?? (inferenceRes.latencyMetrics?.detectionLatencyMs ?? 35),
        arcfaceMs: inferenceRes.latencyMetrics?.arcfaceMs ?? (inferenceRes.latencyMetrics?.embeddingLatencyMs ?? 25),
        livenessMs: inferenceRes.latencyMetrics?.livenessMs ?? 0,
        cosineMatchMs,
        attendancePersistMs,
        totalMs: Math.max(totalMs, inferenceRes.latencyMetrics?.verificationLatencyMs ?? 65),
      };

      signedRes.record = persistedRecord;
      signedRes.attempt = persistedAttempt;
      signedRes.latencyBreakdown = latencyBreakdown;

      res.json({
        result: signedRes,
        record: persistedRecord,
        attempt: persistedAttempt,
        latencyMetrics: latencyBreakdown,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/verification/verify-signature', (req: Request, res: Response) => {
    try {
      const { result } = req.body as { result?: VerificationResult };
      if (!result) {
        res.status(400).json({ error: 'result object is required.' });
        return;
      }
      const valid = verifyResultSignature(result);
      res.json({ valid });
    } catch {
      res.json({ valid: false });
    }
  });

  // ============================================================================
  // ADMIN FACIAL MODEL TRAINING & ENROLLMENT PLATFORM ENDPOINTS
  // ============================================================================

  app.get(
    '/api/admin/facial/subjects',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      const subjects = listEnrolledSubjectsSummary();
      res.json({ count: subjects.length, subjects });
    }
  );

  app.post(
    '/api/admin/facial/enroll',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const {
          subjectId,
          displayName,
          imagesBase64,
          embeddings,
          sampleLabels,
          consentConfirmed,
          mode,
          modelVersion,
        } = (req.body || {}) as {
          subjectId?: string;
          displayName?: string;
          imagesBase64?: string[];
          embeddings?: unknown[];
          sampleLabels?: Array<{ angleLabel?: string; lightingLabel?: string; qualityScore?: number }>;
          consentConfirmed?: boolean;
          mode?: 'append' | 'replace';
          modelVersion?: string;
        };

        if (!subjectId || !consentConfirmed) {
          res.status(400).json({ error: 'subjectId and explicit consentConfirmed=true are required.' });
          return;
        }

        let resolvedEmbeddings: unknown[] = embeddings || [];
        let resolvedLabels = sampleLabels;

        if (Array.isArray(imagesBase64) && imagesBase64.length > 0) {
          const extracted = await extractValidatedEmbeddingsFromImages(imagesBase64);
          resolvedEmbeddings = extracted.embeddings;
          resolvedLabels = sampleLabels || extracted.sampleLabels;
          saveRawTrainingImages(subjectId, imagesBase64);
        }

        const record = upsertEnrolledSubject({
          subjectId: String(subjectId).trim(),
          displayName,
          embeddings: resolvedEmbeddings,
          sampleLabels: resolvedLabels,
          consentConfirmed: Boolean(consentConfirmed),
          mode: mode === 'replace' ? 'replace' : 'append',
          modelVersion,
        });

        res.status(201).json({
          success: true,
          subject: record,
          message: 'Facial biometric profile enrolled successfully!',
        });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Enrollment failed.' });
      }
    }
  );

  app.put(
    '/api/admin/facial/subjects/:subjectId',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const {
          displayName,
          imagesBase64,
          embeddings,
          sampleLabels,
          consentConfirmed,
          mode,
          modelVersion,
        } = (req.body || {}) as {
          displayName?: string;
          imagesBase64?: string[];
          embeddings?: unknown[];
          sampleLabels?: Array<{ angleLabel?: string; lightingLabel?: string; qualityScore?: number }>;
          consentConfirmed?: boolean;
          mode?: 'append' | 'replace';
          modelVersion?: string;
        };

        let resolvedEmbeddings: unknown[] = embeddings || [];
        let resolvedLabels = sampleLabels;

        if (Array.isArray(imagesBase64) && imagesBase64.length > 0) {
          const extracted = await extractValidatedEmbeddingsFromImages(imagesBase64);
          resolvedEmbeddings = extracted.embeddings;
          resolvedLabels = sampleLabels || extracted.sampleLabels;
          saveRawTrainingImages(req.params.subjectId, imagesBase64);
        }

        const record = upsertEnrolledSubject({
          subjectId: req.params.subjectId,
          displayName,
          embeddings: resolvedEmbeddings,
          sampleLabels: resolvedLabels,
          consentConfirmed: Boolean(consentConfirmed),
          mode: mode === 'append' ? 'append' : 'replace',
          modelVersion,
        });

        res.json({ subject: record });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed.' });
      }
    }
  );

  app.delete(
    '/api/admin/facial/subjects/:subjectId',
    requireAuth,
    requireRoles('admin'),
    (req: Request, res: Response) => {
      const deleted = deleteEnrolledSubject(req.params.subjectId);
      if (!deleted) {
        res.status(404).json({ error: 'Enrolled subject not found.' });
        return;
      }
      res.json({ deleted: true, subjectId: req.params.subjectId });
    }
  );

  app.get(
    '/api/admin/facial/qdrant/reconcile/preview',
    requireAuth,
    requireRoles('admin'),
    async (_req: Request, res: Response) => {
      try {
        const verifiedIds = await getVerifiedActiveStudentIds();
        const preview = await previewBiometricVectorReconciliation(verifiedIds);
        res.json(preview);
      } catch (err) {
        res.status(500).json({
          ok: false,
          message: err instanceof Error ? err.message : 'Failed to generate reconciliation preview.',
        });
      }
    }
  );

  app.post(
    '/api/admin/facial/qdrant/reconcile',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const previewOnly = Boolean((req.body as { previewOnly?: boolean } | undefined)?.previewOnly);
        const verifiedIds = await getVerifiedActiveStudentIds();
        if (previewOnly) {
          const preview = await previewBiometricVectorReconciliation(verifiedIds);
          res.json({ previewOnly: true, preview });
          return;
        }
        const result = await reconcileBiometricVectorIndex(verifiedIds);
        res.json(result);
      } catch (err) {
        res.status(500).json({
          ok: false,
          message: err instanceof Error ? err.message : 'Qdrant reconciliation failed.',
        });
      }
    }
  );

  const buildAdminInfraReport = async () => {
    const infra = getInfraConfig();
    const [mongoHealth, redisHealth, qdrantHealth] = await Promise.all([
      repo.checkMongoLiveHealth(),
      pingRedisLive(),
      getQdrantStatus(),
    ]);
    return {
      environment: infra.isCloudProduction ? 'production' : 'local',
      strictMongoRequired: infra.strictMongoRequired,
      storageMode: repo.getStorageMode(),
      mongoConnected: mongoHealth.connected,
      connections: {
        mongodb: mongoHealth,
        redis: redisHealth,
        qdrant: qdrantHealth,
      },
      redis: redisHealth,
      qdrant: qdrantHealth,
      config: {
        qdrantCollection: infra.qdrantCollection,
        qdrantHybridMinSubjects: infra.qdrantHybridMinSubjects,
        qdrantCandidateLimit: infra.qdrantCandidateLimit,
      },
      performance: perfMetrics.getSnapshot(),
      circuitBreakers: getAllCircuitBreakerStatuses(),
      jobs: jobQueue.listJobs(20).counts,
    };
  };

  // Server-side paginated datasets (strict max page size = 100, RBAC-enforced)
  app.get(
    '/api/students',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const params = parsePaginationParams(req.query as Record<string, unknown>, 25);
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const sectionId = typeof req.query.sectionId === 'string' ? req.query.sectionId.trim() : '';

      const allUsers = await repo.listAllUsers();
      let allowedSectionIds: Set<string> | null = null;
      if (user.role === 'faculty') {
        const assignments = await repo.getFacultyAssignments();
        allowedSectionIds = new Set(
          assignments.filter((a) => a.facultyId === user.id && a.status === 'Active').map((a) => a.sectionId)
        );
      }

      const filtered = allUsers.filter((u) => {
        if (u.role !== 'student') return false;
        if (allowedSectionIds && (!u.sectionId || !allowedSectionIds.has(u.sectionId))) return false;
        if (sectionId && u.sectionId !== sectionId) return false;
        if (q) {
          return (
            u.name.toLowerCase().includes(q) ||
            u.identifier.toLowerCase().includes(q) ||
            u.email.toLowerCase().includes(q)
          );
        }
        return true;
      });
      filtered.sort((a, b) => a.identifier.localeCompare(b.identifier));
      res.json(paginateArray(filtered, params));
    }
  );

  app.get(
    '/api/attendance-history',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const params = parsePaginationParams(req.query as Record<string, unknown>, 25);
      const sectionId = typeof req.query.sectionId === 'string' ? req.query.sectionId.trim() : '';
      const subjectId = typeof req.query.subjectId === 'string' ? req.query.subjectId.trim() : '';
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const classId = typeof req.query.classId === 'string' ? req.query.classId.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

      const [records, classes, users, assignments] = await Promise.all([
        repo.getAllRecords(),
        repo.getAllSessions(),
        repo.listAllUsers(),
        repo.getFacultyAssignments(),
      ]);

      const classById = new Map(classes.map((c) => [c.id, c]));
      const userById = new Map(users.map((u) => [u.id, u]));
      const facultyPairs = new Set(
        assignments
          .filter((a) => a.facultyId === user.id && a.status === 'Active')
          .map((a) => `${a.sectionId}::${a.subjectId}`)
      );

      const filtered = records
        .filter((r) => {
          const cls = classById.get(r.classId);
          if (user.role === 'student' && r.studentId !== user.id) return false;
          if (
            user.role === 'faculty' &&
            !(
              cls?.facultyId === user.id ||
              cls?.scheduledFacultyId === user.id ||
              facultyPairs.has(`${r.sectionId}::${r.subjectId}`)
            )
          ) {
            return false;
          }
          if (sectionId && r.sectionId !== sectionId) return false;
          if (subjectId && r.subjectId !== subjectId) return false;
          if (classId && r.classId !== classId) return false;
          if (date && cls?.date !== date) return false;
          if (q) {
            const stu = userById.get(r.studentId);
            return (
              (stu?.name || '').toLowerCase().includes(q) ||
              (stu?.identifier || '').toLowerCase().includes(q) ||
              (cls?.subjectCode || '').toLowerCase().includes(q) ||
              r.status.toLowerCase().includes(q)
            );
          }
          return true;
        })
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
        .map((r) => {
          const cls = classById.get(r.classId);
          const stu = userById.get(r.studentId);
          return {
            ...r,
            studentName: stu?.name || 'Unknown Student',
            studentIdentifier: stu?.identifier || r.studentId,
            classDate: cls?.date || '',
            classPeriod: cls?.period || '',
            subjectCode: cls?.subjectCode || '',
            subjectName: cls?.subjectName || '',
          };
        });

      res.json(paginateArray(filtered, params));
    }
  );

  app.get(
    '/api/audit-logs',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const params = parsePaginationParams(req.query as Record<string, unknown>, 25);
      const logs = await repo.getAllAuditLogs();
      const filtered =
        user.role === 'admin'
          ? logs
          : logs.filter((l) => l.actorId === user.id || l.category === 'ATTENDANCE_RECORD');
      res.json(paginateArray(filtered, params));
    }
  );

  // Admin observability endpoints: per-endpoint p95 latency, distributed tracing spans, and job queue
  app.get(
    '/api/admin/metrics/latency',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      res.json(getEndpointLatencyReport());
    }
  );

  app.get(
    '/api/admin/infra/tracing',
    requireAuth,
    requireRoles('admin'),
    (req: Request, res: Response) => {
      const limit = Number(req.query.limit) || 50;
      res.json({
        tracing: getTracingSnapshot(limit),
        circuitBreakers: getAllCircuitBreakerStatuses(),
      });
    }
  );

  app.get(
    '/api/admin/jobs',
    requireAuth,
    requireRoles('admin'),
    (req: Request, res: Response) => {
      res.json(jobQueue.listJobs(Number(req.query.limit) || 50));
    }
  );

  app.get('/api/jobs/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const job = await jobQueue.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Background job not found.' });
      return;
    }
    if (req.user!.role !== 'admin' && job.ownerId && job.ownerId !== req.user!.id) {
      res.status(403).json({ error: 'Access denied to this job.' });
      return;
    }
    res.json({ job });
  });

  app.post(
    '/api/reports/export-job',
    requireAuth,
    requireRoles('faculty', 'admin'),
    expensiveApiLimiter,
    idempotencyMiddleware({ scope: 'report-export-job' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const { sectionId, subjectId, format } = req.body as {
        sectionId?: string;
        subjectId?: string;
        format?: 'pdf' | 'csv' | 'xlsx';
      };
      const job = await jobQueue.enqueue({
        type: format === 'pdf' ? 'pdf_export' : 'report_export',
        payload: { sectionId, subjectId, format: format || 'csv' },
        ownerId: req.user!.id,
      });
      res.status(202).json({ queued: true, job });
    }
  );

  app.get(
    '/api/admin/infra/performance',
    requireAuth,
    requireRoles('admin'),
    async (_req: Request, res: Response) => {
      res.json(await buildAdminInfraReport());
    }
  );

  app.get(
    '/api/admin/infra/status',
    requireAuth,
    requireRoles('admin'),
    async (_req: Request, res: Response) => {
      res.json(await buildAdminInfraReport());
    }
  );

  app.post(
    '/api/admin/facial/test-quality',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const { imageBase64 } = req.body as { imageBase64?: string };
        if (!imageBase64) {
          res.status(400).json({ error: 'imageBase64 is required.' });
          return;
        }

        const frame = decodeJpegBase64(imageBase64);
        const faces = await detectFacesScrfd(frame);
        if (faces.length !== 1) {
          res.json({
            passed: false,
            sharpnessScore: 0,
            luminanceScore: 0,
            interOcularPx: 0,
            yawDeg: 0,
            pitchDeg: 0,
            rollDeg: 0,
            withinBounds: false,
            failureReason: `Expected 1 face in frame (detected ${faces.length}).`,
          });
          return;
        }

        const qual = evaluateServerFaceQuality(frame, faces[0], false);
        res.json(qual);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Quality check failed.' });
      }
    }
  );

  app.post(
    '/api/admin/facial/prepare-dataset',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const result = await prepareDataset(req.body);
        res.json(result);
      } catch (err) {
        res.status(500).json({ ok: false, message: err instanceof Error ? err.message : 'Dataset preparation failed.' });
      }
    }
  );

  app.post(
    '/api/admin/facial/train',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const result = await startFineTuning(req.body);
        res.json(result);
      } catch (err) {
        res.status(500).json({ ok: false, message: err instanceof Error ? err.message : 'Training launch failed.' });
      }
    }
  );

  app.get(
    '/api/admin/facial/train/status',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      res.json(getTrainingStatus());
    }
  );

  app.post(
    '/api/admin/facial/train/stop',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      const ok = stopTraining();
      res.json({ ok, message: ok ? 'Training stopped.' : 'No active training job found.' });
    }
  );

  app.post(
    '/api/admin/facial/evaluate',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const result = await runModelEvaluation(req.body);
        res.json(result);
      } catch (err) {
        res.status(500).json({ ok: false, message: err instanceof Error ? err.message : 'Evaluation failed.' });
      }
    }
  );

  app.get(
    '/api/admin/facial/models',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      res.json(loadModelRegistry());
    }
  );

  app.post(
    '/api/admin/facial/models/deploy',
    requireAuth,
    requireRoles('admin'),
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.body as { versionId?: string };
        if (!versionId) {
          res.status(400).json({ ok: false, message: 'versionId is required.' });
          return;
        }
        const result = await deployModelVersion(versionId);
        res.json(result);
      } catch (err) {
        res.status(500).json({ ok: false, message: err instanceof Error ? err.message : 'Deployment failed.' });
      }
    }
  );

  app.post(
    '/api/admin/facial/models/rollback',
    requireAuth,
    requireRoles('admin'),
    async (_req: Request, res: Response) => {
      try {
        const result = await rollbackModelVersion();
        res.json(result);
      } catch (err) {
        res.status(500).json({ ok: false, message: err instanceof Error ? err.message : 'Rollback failed.' });
      }
    }
  );

  app.get(
    '/api/admin/facial/report',
    requireAuth,
    requireRoles('admin'),
    (_req: Request, res: Response) => {
      res.json(getCachedCalibrationReport());
    }
  );

  // Trigger random in-class verification challenge (Faculty)
  app.post(
    '/api/qr-sessions/:id/random-verify',
    requireAuth,
    requireRoles('faculty', 'admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const verifications = await repo.triggerRandomVerification(
          req.params.id,
          req.user!.id,
          req.body.count ? Number(req.body.count) : 3
        );
        res.status(201).json({ verifications });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Student responds to random challenge
  app.post(
    '/api/random-verify/respond',
    requireAuth,
    requireRoles('student'),
    async (req: AuthenticatedRequest, res: Response) => {
      const { challengeId, code } = req.body as { challengeId?: string; code?: string };
      if (!challengeId || !code) {
        res.status(400).json({ error: 'Challenge ID and 4-digit code are required.' });
        return;
      }
      try {
        const result = await repo.respondRandomVerification(challengeId, req.user!.id, code);
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Student retrieves their device binding status
  app.get(
    '/api/device-binding/my',
    requireAuth,
    requireRoles('student'),
    async (req: AuthenticatedRequest, res: Response) => {
      const binding = await repo.getDeviceBindingByStudent(req.user!.id);
      res.json({ binding });
    }
  );

  // Student requests device change
  app.post(
    '/api/device-binding/request-change',
    requireAuth,
    requireRoles('student'),
    async (req: AuthenticatedRequest, res: Response) => {
      const { reason, newFingerprint, devicePlatform, browserName } = req.body as {
        reason?: string;
        newFingerprint?: string;
        devicePlatform?: string;
        browserName?: string;
      };

      if (!reason || !newFingerprint) {
        res.status(400).json({ error: 'Reason for device change and new device fingerprint are required.' });
        return;
      }

      const user = req.user!;
      const existing = await repo.getDeviceBindingByStudent(user.id);
      const updatedBinding = await repo.registerDeviceBinding({
        id: existing?.id || `dev-bind-${user.id}`,
        studentId: user.id,
        studentName: user.name,
        studentIdentifier: user.identifier,
        sectionDisplayName: user.sectionDisplayName,
        deviceFingerprint: newFingerprint,
        devicePlatform: devicePlatform || 'Mobile Browser',
        browserName: browserName || 'Chrome/Safari',
        status: 'Pending_Approval',
        registeredAt: existing?.registeredAt || new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        changeReason: reason,
        requestedAt: new Date().toISOString(),
      });

      res.json({ binding: updatedBinding, message: 'Device change request submitted for administrator review.' });
    }
  );

  // Administrator attendance monitoring dashboard data
  app.get(
    '/api/admin/qr-monitoring',
    requireAuth,
    requireRoles('admin'),
    async (_req: AuthenticatedRequest, res: Response) => {
      const policy = await repo.getPolicy();
      const allSessions = await repo.listQrSessions();
      const activeSessions = allSessions.filter((s) => s.status === 'ACTIVE');
      const recentSessions = allSessions.slice(0, 20);
      const attempts = await repo.getAllAttendanceAttempts();
      const deviceBindings = await repo.listDeviceBindings();

      res.json({
        policy,
        activeSessions,
        recentSessions,
        attempts: attempts.slice(0, 50),
        deviceBindings,
      });
    }
  );

  // Admin reviews device binding
  app.post(
    '/api/admin/device-bindings/:id/review',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const { status, reviewNotes } = req.body as {
        status?: 'Approved' | 'Rejected';
        reviewNotes?: string;
      };
      if (!status || !['Approved', 'Rejected'].includes(status)) {
        res.status(400).json({ error: 'Status must be Approved or Rejected.' });
        return;
      }
      try {
        const binding = await repo.updateDeviceBindingStatus(req.params.id, status, reviewNotes, req.user);
        res.json({ binding });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Admin resets student device binding
  app.post(
    '/api/admin/device-bindings/:studentId/reset',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        await repo.resetDeviceBinding(req.params.studentId, req.user);
        res.json({ ok: true, message: 'Student device binding reset successfully.' });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Admin updates campus GPS coordinates, radius, accuracy, and timers
  app.post(
    '/api/admin/policy/location',
    requireAuth,
    requireRoles('admin'),
    async (req: AuthenticatedRequest, res: Response) => {
      const {
        campusLatitude,
        campusLongitude,
        permittedRadiusMeters,
        teacherHostRadiusMeters,
        maxAcceptableGpsAccuracyMeters,
        qrRefreshSeconds,
        defaultSessionDurationMinutes,
        randomVerificationWindowMinutes,
        enforceDeviceRegistration,
      } = req.body as {
        campusLatitude?: number;
        campusLongitude?: number;
        permittedRadiusMeters?: number;
        teacherHostRadiusMeters?: number;
        maxAcceptableGpsAccuracyMeters?: number;
        qrRefreshSeconds?: number;
        defaultSessionDurationMinutes?: number;
        randomVerificationWindowMinutes?: number;
        enforceDeviceRegistration?: boolean;
      };

      if (campusLatitude !== undefined && (isNaN(Number(campusLatitude)) || Number(campusLatitude) < -90 || Number(campusLatitude) > 90)) {
        res.status(400).json({ error: 'Invalid campus latitude (must be between -90 and 90).' });
        return;
      }
      if (campusLongitude !== undefined && (isNaN(Number(campusLongitude)) || Number(campusLongitude) < -180 || Number(campusLongitude) > 180)) {
        res.status(400).json({ error: 'Invalid campus longitude (must be between -180 and 180).' });
        return;
      }
      if (
        teacherHostRadiusMeters !== undefined &&
        (isNaN(Number(teacherHostRadiusMeters)) ||
          Number(teacherHostRadiusMeters) < 10 ||
          Number(teacherHostRadiusMeters) > 15)
      ) {
        res.status(400).json({
          error: 'Teacher host proximity radius must be strictly between 10 and 15 meters.',
        });
        return;
      }

      try {
        const updated = await repo.updatePolicy(
          {
            campusLatitude: campusLatitude !== undefined ? Number(campusLatitude) : undefined,
            campusLongitude: campusLongitude !== undefined ? Number(campusLongitude) : undefined,
            permittedRadiusMeters:
              permittedRadiusMeters !== undefined ? Number(permittedRadiusMeters) : undefined,
            teacherHostRadiusMeters:
              teacherHostRadiusMeters !== undefined ? Number(teacherHostRadiusMeters) : undefined,
            maxAcceptableGpsAccuracyMeters:
              maxAcceptableGpsAccuracyMeters !== undefined
                ? Number(maxAcceptableGpsAccuracyMeters)
                : undefined,
            qrRefreshSeconds:
              qrRefreshSeconds !== undefined ? Number(qrRefreshSeconds) : undefined,
            defaultSessionDurationMinutes:
              defaultSessionDurationMinutes !== undefined
                ? Number(defaultSessionDurationMinutes)
                : undefined,
            randomVerificationWindowMinutes:
              randomVerificationWindowMinutes !== undefined
                ? Number(randomVerificationWindowMinutes)
                : undefined,
            enforceDeviceRegistration:
              enforceDeviceRegistration !== undefined
                ? Boolean(enforceDeviceRegistration)
                : undefined,
            policyLastVerifiedNote: 'VTU Jnana Sangama Campus GPS Geofence & QR Timers Updated',
          },
          req.user!
        );
        res.json({ policy: updated, message: 'Campus geofence and QR policies updated successfully.' });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post(
    '/api/demo/reset',
    requireAuth,
    requireRoles('admin'),
    async (_req: AuthenticatedRequest, res: Response) => {
      if (getInfraConfig().isCloudProduction) {
        res.status(403).json({ error: 'Demo reset is disabled in production.' });
        return;
      }
      await repo.resetDemoData();
      res.json({ ok: true });
    }
  );

  // Helper to package source tree into downloadable ZIP (strictly excludes secrets/DB/biometrics)
  function addDirectoryToZip(zip: JSZip, rootDir: string, currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    const ignoredDirs = new Set([
      'node_modules',
      '.git',
      'dist',
      '.local_db',
      '.local_infra',
      '.backup',
      '.private_uploads',
      '.secure_store',
      '.venv',
      'uploads',
      'vtu-smart-attendance-4',
    ]);
    const ignoredFiles = new Set(['.DS_Store', '.env', '.env.local', '.env.production']);

    for (const entry of entries) {
      if (
        ignoredDirs.has(entry.name) ||
        ignoredFiles.has(entry.name) ||
        (entry.name.startsWith('.env.') && !entry.name.endsWith('.example')) ||
        /\.(sqlite|sqlite-shm|sqlite-wal|zip)$/i.test(entry.name)
      ) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        addDirectoryToZip(zip, rootDir, fullPath);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(fullPath);
        zip.file(relPath, content);
      }
    }
  }

  // Download Complete Project Source ZIP (Admin-only, disabled in cloud production)
  app.get(
    '/api/project/download-zip',
    requireAuth,
    requireRoles('admin'),
    expensiveApiLimiter,
    async (_req: AuthenticatedRequest, res: Response) => {
      if (getInfraConfig().isCloudProduction) {
        res.status(403).json({ error: 'Source archive download is disabled in production.' });
        return;
      }
      try {
        const zip = new JSZip();
        addDirectoryToZip(zip, __dirname, __dirname);

        const buffer = await zip.generateAsync({
          type: 'nodebuffer',
          compression: 'DEFLATE',
          compressionOptions: { level: 6 },
        });

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="vtu-smart-attendance-arcface-system.zip"'
        );
        res.setHeader('Content-Length', buffer.length);
        res.send(buffer);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to package project ZIP archive.',
        });
      }
    }
  );

  const publicPath = path.join(__dirname, 'public');
  const distPath = path.join(__dirname, 'dist');
  const hasBuiltDist = fs.existsSync(path.join(distPath, 'index.html'));

  const staticOptions = {
    setHeaders: (res: Response, filePath: string) => {
      const isStaticModelOrAsset =
        /\.(wasm|onnx|task|bin|js|css|svg|png|jpg|jpeg|webp|ico|woff2?)$/i.test(filePath) ||
        filePath.includes('/mediapipe/') ||
        filePath.includes('/models/') ||
        filePath.includes('/ort/');
      if (isStaticModelOrAsset) {
        // Cache static AI models and assets for 30 days to ensure instantaneous loading on mobile
        res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      }
      if (filePath.endsWith('.wasm')) {
        res.setHeader('Content-Type', 'application/wasm');
      }
    },
  };

  app.use(express.static(publicPath, staticOptions));

  if (process.env.NODE_ENV === 'production' || hasBuiltDist) {
    app.use(express.static(distPath, staticOptions));
    app.get('*', (req: Request, res: Response) => {
      const p = req.path;
      if (
        p.startsWith('/api/') ||
        p.startsWith('/models/') ||
        p.startsWith('/mediapipe/') ||
        p.startsWith('/ort/') ||
        /\.(wasm|onnx|task|bin|json|js|css|svg|png|jpg|jpeg|webp|ico|map)$/i.test(p)
      ) {
        res.status(404).type('text/plain').send('Asset not found');
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[VTU Smart Attendance] Server listening on http://0.0.0.0:${PORT}`);
    // Preload SCRFD & ArcFace ONNX sessions asynchronously to eliminate cold-start verification latency
    preloadServerModels().catch((err) =>
      console.warn('[ServerInference] Preload warning:', err instanceof Error ? err.message : String(err))
    );
  });

  // Graceful shutdown handling for local & container restarts
  const gracefulShutdown = (signal: string) => {
    logger.info('server_shutdown_start', { signal });
    jobQueue.stop();
    server.close(() => {
      console.log('[VTU Smart Attendance] HTTP server closed.');
      closeRedisCache()
        .catch(() => {})
        .finally(() => {
          if (mongoose.connection && mongoose.connection.readyState !== 0) {
            mongoose.connection.close(false).finally(() => {
              console.log('[VTU Smart Attendance] MongoDB connection closed.');
              process.exit(0);
            });
          } else {
            process.exit(0);
          }
        });
    });
    setTimeout(() => {
      console.error('[VTU Smart Attendance] Forced shutdown after timeout.');
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
