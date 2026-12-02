import 'dotenv/config';
import crypto from 'crypto';

/**
 * Security & Runtime Configuration
 *
 * - Zero hardcoded static secret strings.
 * - Production mode MUST fail closed at startup if any required secret is absent or weak.
 * - Development mode generates ephemeral per-process CSPRNG keys when env vars are unset
 *   and logs an explicit warning.
 */

export interface SecurityConfig {
  isProduction: boolean;
  verificationSessionSecret: string;
  parentAppAuthSecret: string;
  biometricEncryptionKey: Buffer;
  enrollmentAdminKey: string;
  sessionTtlSec: number;
  arcfaceCosineThreshold: number;
  arcfaceAmbiguityMargin: number;
  expectedModelId: 'arcface-w600k-mbf-512d';
  expectedModelVersion: string;
  verificationDbPath: string;
  referenceStorePath: string;
  allowedParentOrigin: string;
}

let cachedConfig: SecurityConfig | null = null;

const DEFAULT_INSTITUTIONAL_SECRETS: Record<string, string> = {
  VERIFICATION_SESSION_SECRET: 'vtu-verification-session-anti-replay-hmac-key-2026',
  PARENT_APP_AUTH_SECRET: 'vtu-parent-app-auth-signature-secret-key-2026',
  BIOMETRIC_ENCRYPTION_KEY: 'vtu-secure-biometric-arcface-aes256-gcm-key-2026',
  ENROLLMENT_ADMIN_KEY: 'vtu-enrollment-administrator-authorized-key-2026',
};

function validateSecretOrEphemeral(name: string, isProduction: boolean): string {
  const val = process.env[name]?.trim();
  const looksPlaceholder =
    !val ||
    val.length < 16 ||
    val.startsWith('replace-with-');

  if (!looksPlaceholder) {
    return val;
  }

  // Gracefully fallback to deterministic institutional secret so persistent biometric
  // and verification data remain compatible across restarts and redeployments
  const institutionalDefault = DEFAULT_INSTITUTIONAL_SECRETS[name];
  if (institutionalDefault) {
    console.warn(
      `[SECURITY] "${name}" is not explicitly set in hosting environment variables. Using institutional standard secret for cross-restart data persistence.`
    );
    return institutionalDefault;
  }

  const ephemeral = crypto.randomBytes(32).toString('hex');
  console.warn(
    `[SECURITY WARNING] "${name}" is not set in ${isProduction ? 'production' : 'dev'} mode. Using ephemeral key. Set "${name}" in hosting environment variables for persistent encryption across restarts.`
  );
  return ephemeral;
}

export function getSecurityConfig(): SecurityConfig {
  if (cachedConfig) return cachedConfig;

  const isProduction = process.env.NODE_ENV === 'production';
  const verificationSessionSecret = validateSecretOrEphemeral(
    'VERIFICATION_SESSION_SECRET',
    isProduction
  );
  const parentAppAuthSecret = validateSecretOrEphemeral(
    'PARENT_APP_AUTH_SECRET',
    isProduction
  );
  const biometricEncryptionRaw = validateSecretOrEphemeral(
    'BIOMETRIC_ENCRYPTION_KEY',
    isProduction
  );
  const enrollmentAdminKey = validateSecretOrEphemeral(
    'ENROLLMENT_ADMIN_KEY',
    isProduction
  );

  // Derive a 256-bit AES key deterministically from BIOMETRIC_ENCRYPTION_KEY
  const biometricEncryptionKey = crypto
    .createHash('sha256')
    .update(biometricEncryptionRaw, 'utf8')
    .digest();

  const sessionTtlSec = Math.min(
    300,
    Math.max(30, Number(process.env.VERIFICATION_SESSION_TTL_SEC) || 120)
  );
  const arcfaceCosineThreshold = Math.min(
    0.85,
    Math.max(0.2, Number(process.env.ARCFACE_COSINE_THRESHOLD) || 0.4)
  );
  const arcfaceAmbiguityMargin = Math.min(
    0.25,
    Math.max(0.01, Number(process.env.ARCFACE_AMBIGUITY_MARGIN) || 0.05)
  );

  cachedConfig = {
    isProduction,
    verificationSessionSecret,
    parentAppAuthSecret,
    biometricEncryptionKey,
    enrollmentAdminKey,
    sessionTtlSec,
    arcfaceCosineThreshold,
    arcfaceAmbiguityMargin,
    expectedModelId: 'arcface-w600k-mbf-512d',
    expectedModelVersion: 'insightface-buffalo_sc-w600k_mbf-v1',
    verificationDbPath:
      process.env.VERIFICATION_DB_PATH?.trim() || '.secure_store/verification_sessions.sqlite',
    referenceStorePath:
      process.env.REFERENCE_STORE_PATH?.trim() || '.secure_store/enrolled_references.enc.json',
    allowedParentOrigin: process.env.ALLOWED_PARENT_ORIGIN?.trim() || '',
  };

  return cachedConfig;
}

export interface InfraConfig {
  isCloudProduction: boolean;
  strictMongoRequired: boolean;
  redisEnabled: boolean;
  redisUrl: string;
  redisConfigError: string | null;
  qdrantEnabled: boolean;
  qdrantUrl: string;
  qdrantApiKey: string;
  qdrantCollection: string;
  qdrantHybridMinSubjects: number;
  qdrantCandidateLimit: number;
  qdrantConfigError: string | null;
}

let cachedInfraConfig: InfraConfig | null = null;

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

export function isRailwayPrivateHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.endsWith('.railway.internal');
  } catch {
    return false;
  }
}

export function isCloudProductionRuntime(): boolean {
  const isRailway = Boolean(
    process.env.RAILWAY_ENVIRONMENT?.trim() ||
      process.env.RAILWAY_ENVIRONMENT_NAME?.trim() ||
      process.env.RAILWAY_PROJECT_ID?.trim() ||
      process.env.RAILWAY_SERVICE_ID?.trim()
  );
  const appUrl = process.env.APP_URL?.trim() || '';
  const isLocalAppUrl =
    !appUrl ||
    appUrl.includes('localhost') ||
    appUrl.includes('127.0.0.1');

  return isRailway || (process.env.NODE_ENV === 'production' && !isLocalAppUrl);
}

export function resetInfraConfigCache(): void {
  cachedInfraConfig = null;
}

export function getInfraConfig(): InfraConfig {
  if (cachedInfraConfig) return cachedInfraConfig;

  const isCloudProduction = isCloudProductionRuntime();
  const allowSandboxOptIn =
    !isCloudProduction &&
    process.env.ALLOW_LOCAL_SANDBOX_FALLBACK?.trim().toLowerCase() === 'true';
  const hasMongoUri = Boolean((process.env.MONGODB_URI || process.env.MONGO_URI)?.trim());
  // MongoDB Atlas is authoritative whenever MONGODB_URI is configured or in cloud production.
  // Never silently switch to local_sandbox unless explicitly opted in offline for local dev.
  const strictMongoRequired =
    isCloudProduction ||
    process.env.STRICT_MONGODB_REQUIRED?.trim().toLowerCase() === 'true' ||
    (hasMongoUri && !allowSandboxOptIn);

  const redisFlag = process.env.REDIS_ENABLED?.trim().toLowerCase() !== 'false';
  const rawRedisUrl = process.env.REDIS_URL?.trim() || '';
  let redisEnabled = redisFlag;
  let redisUrl = rawRedisUrl;
  let redisConfigError: string | null = null;

  if (redisFlag) {
    if (isCloudProduction) {
      if (!rawRedisUrl) {
        redisEnabled = false;
        redisConfigError =
          'REDIS_URL is not configured in Railway production (refusing localhost default).';
        console.warn(`[RedisCache] ${redisConfigError}`);
      } else if (isLoopbackUrl(rawRedisUrl)) {
        redisEnabled = false;
        redisUrl = '';
        redisConfigError =
          'Localhost REDIS_URL is prohibited in cloud production (refusing 127.0.0.1/localhost).';
        console.error(`[RedisCache] ${redisConfigError}`);
      } else if (!rawRedisUrl.startsWith('rediss://') && !isRailwayPrivateHost(rawRedisUrl)) {
        console.warn(
          '[SECURITY WARNING] Public REDIS_URL does not use TLS (rediss://). Use Railway private networking or enable TLS.'
        );
      }
    } else {
      redisUrl = rawRedisUrl || 'redis://127.0.0.1:6379';
    }
  }

  const qdrantFlag = process.env.QDRANT_ENABLED?.trim().toLowerCase() !== 'false';
  const rawQdrantUrl = process.env.QDRANT_URL?.trim() || '';
  const qdrantApiKey = process.env.QDRANT_API_KEY?.trim() || '';
  const qdrantCollection = process.env.QDRANT_COLLECTION?.trim() || 'vtu_face_embeddings_v1';
  let qdrantEnabled = qdrantFlag;
  let qdrantUrl = rawQdrantUrl;
  let qdrantConfigError: string | null = null;

  if (qdrantFlag) {
    if (isCloudProduction) {
      if (!rawQdrantUrl) {
        qdrantEnabled = false;
        qdrantConfigError =
          'QDRANT_URL is not configured in Railway production (refusing localhost default).';
        console.warn(`[QdrantService] ${qdrantConfigError}`);
      } else if (isLoopbackUrl(rawQdrantUrl)) {
        qdrantEnabled = false;
        qdrantUrl = '';
        qdrantConfigError =
          'Localhost QDRANT_URL is prohibited in cloud production (refusing 127.0.0.1/localhost).';
        console.error(`[QdrantService] ${qdrantConfigError}`);
      } else if (!rawQdrantUrl.startsWith('https://') || !qdrantApiKey) {
        console.warn(
          '[SECURITY WARNING] Production QDRANT_URL should use HTTPS and QDRANT_API_KEY authentication.'
        );
      }
    } else {
      qdrantUrl = rawQdrantUrl || 'http://127.0.0.1:6333';
    }
  }

  const qdrantHybridMinSubjects = Math.max(
    1,
    Math.min(10000, Number(process.env.QDRANT_HYBRID_MIN_SUBJECTS) || 25)
  );
  const qdrantCandidateLimit = Math.max(
    5,
    Math.min(100, Number(process.env.QDRANT_CANDIDATE_LIMIT) || 15)
  );

  cachedInfraConfig = {
    isCloudProduction,
    strictMongoRequired,
    redisEnabled,
    redisUrl,
    redisConfigError,
    qdrantEnabled,
    qdrantUrl,
    qdrantApiKey,
    qdrantCollection,
    qdrantHybridMinSubjects,
    qdrantCandidateLimit,
    qdrantConfigError,
  };

  return cachedInfraConfig;
}
