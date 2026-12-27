import argon2 from 'argon2';
import bcrypt from 'bcryptjs';
import { NextFunction, Request, Response } from 'express';
import { isCloudProductionRuntime } from './config.ts';

/**
 * Security Utilities:
 * - Argon2id password hashing with transparent legacy bcrypt verification & upgrade.
 * - Recursive NoSQL injection & prototype-pollution sanitizer.
 * - Environment-aware secure cookie options (HTTPS/production => Secure, local HTTP => compatible).
 * - HTTP security headers.
 * - Recursive sensitive-field redaction for structured logs.
 */

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
} as const;

export function isArgon2Hash(hash: string): boolean {
  return typeof hash === 'string' && hash.startsWith('$argon2id$');
}

export function isBcryptHash(hash: string): boolean {
  return typeof hash === 'string' && /^\$2[aby]\$\d{2}\$/.test(hash);
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { ...ARGON2_OPTIONS, raw: false });
}

export async function verifyPassword(
  plain: string,
  storedHash: string
): Promise<{ valid: boolean; needsRehash: boolean }> {
  if (!plain || !storedHash) {
    return { valid: false, needsRehash: false };
  }

  try {
    if (isArgon2Hash(storedHash)) {
      const valid = await argon2.verify(storedHash, plain);
      return { valid, needsRehash: valid && argon2.needsRehash(storedHash, ARGON2_OPTIONS) };
    }
    if (isBcryptHash(storedHash)) {
      const valid = await bcrypt.compare(plain, storedHash);
      return { valid, needsRehash: valid };
    }
  } catch {
    return { valid: false, needsRehash: false };
  }
  return { valid: false, needsRehash: false };
}

/**
 * Escapes regex metacharacters so user input can never trigger ReDoS or operator abuse.
 */
export function escapeRegex(raw: string): string {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SanitizeResult {
  cleaned: unknown;
  blockedKeys: string[];
}

export function sanitizeNoSqlValue(input: unknown, depth = 0): SanitizeResult {
  if (depth > 12 || input === null || input === undefined) {
    return { cleaned: input, blockedKeys: [] };
  }
  if (Array.isArray(input)) {
    const blockedKeys: string[] = [];
    const arr = input.map((item) => {
      const r = sanitizeNoSqlValue(item, depth + 1);
      blockedKeys.push(...r.blockedKeys);
      return r.cleaned;
    });
    return { cleaned: arr, blockedKeys };
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    const blockedKeys: string[] = [];
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k) || k.startsWith('$') || k.includes('.')) {
        blockedKeys.push(k);
        continue;
      }
      const r = sanitizeNoSqlValue(v, depth + 1);
      blockedKeys.push(...r.blockedKeys);
      out[k] = r.cleaned;
    }
    return { cleaned: out, blockedKeys };
  }
  return { cleaned: input, blockedKeys: [] };
}

/**
 * Express middleware that rejects malicious MongoDB operator keys (`$gt`, `$ne`, `$where`, etc.)
 * and prototype-pollution keys across req.body, req.query, and req.params.
 */
export function noSqlSanitizeMiddleware(req: Request, res: Response, next: NextFunction): void {
  const blocked: string[] = [];

  if (req.body && typeof req.body === 'object') {
    const r = sanitizeNoSqlValue(req.body);
    if (r.blockedKeys.length > 0) blocked.push(...r.blockedKeys);
    req.body = r.cleaned;
  }

  if (req.query && typeof req.query === 'object') {
    const r = sanitizeNoSqlValue(req.query);
    if (r.blockedKeys.length > 0) blocked.push(...r.blockedKeys);
    // Express query object may be a getter in newer versions; replace safely when writable
    try {
      req.query = r.cleaned as typeof req.query;
    } catch {
      for (const k of Object.keys(req.query)) {
        if (FORBIDDEN_KEYS.has(k) || k.startsWith('$') || k.includes('.')) {
          delete (req.query as Record<string, unknown>)[k];
        }
      }
    }
  }

  if (req.params && typeof req.params === 'object') {
    const r = sanitizeNoSqlValue(req.params);
    if (r.blockedKeys.length > 0) blocked.push(...r.blockedKeys);
  }

  if (blocked.length > 0) {
    res.status(400).json({
      error: 'Invalid input detected: forbidden query operators are not permitted.',
      code: 'NOSQL_INJECTION_BLOCKED',
    });
    return;
  }

  next();
}

export function shouldUseSecureCookie(req?: Request): boolean {
  if (isCloudProductionRuntime()) return true;
  const appUrl = (process.env.APP_URL || '').trim().toLowerCase();
  if (appUrl.startsWith('https://')) return true;
  if (req) {
    const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (req.secure || fwdProto === 'https') return true;
  }
  return false;
}

export function getSessionCookieOptions(req?: Request): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax';
  maxAge: number;
  path: string;
} {
  return {
    httpOnly: true,
    secure: shouldUseSecureCookie(req),
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  };
}

export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
  res.removeHeader('X-Powered-By');
  if (isCloudProductionRuntime()) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

const SENSITIVE_KEY_PATTERN =
  /password|passhash|token|secret|apikey|api_key|authorization|cookie|otp|code|liveframe|evidenceframes|embedding|descriptor|encryptedvectors|mongodb_uri|redis_url|qdrant_api_key/i;

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return `[IMAGE_REDACTED len=${value.length}]`;
    if (value.length > 200 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      return `[BLOB_REDACTED len=${value.length}]`;
    }
    return value
      .replace(/mongodb\+srv:\/\/[^@\s]+@/gi, 'mongodb+srv://[REDACTED]@')
      .replace(/redis:\/\/[^@\s]+@/gi, 'redis://[REDACTED]@')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  }
  if (Array.isArray(value)) {
    if (value.length > 20 && value.every((x) => typeof x === 'number')) {
      return `[VECTOR_REDACTED dim=${value.length}]`;
    }
    return value.slice(0, 20).map((item) => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}
