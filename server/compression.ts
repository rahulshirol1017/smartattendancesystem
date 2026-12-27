import { NextFunction, Request, Response } from 'express';
import zlib from 'zlib';

/**
 * Brotli-first HTTP Compression Middleware with Gzip Fallback
 *
 * Uses built-in Node.js `node:zlib` (zero extra npm dependencies).
 * Compresses HTML, CSS, JavaScript, JSON, SVG, XML, and plain-text payloads >= 1 KB.
 * Skips already-compressed binary assets (.jpeg, .webp, .png, .pdf, .zip, .onnx, .wasm).
 */

const COMPRESSIBLE_CONTENT_TYPE =
  /^(text\/|application\/(json|javascript|xml|x-javascript|manifest\+json)|image\/svg\+xml)/i;

const MIN_COMPRESS_BYTES = 1024;

export function brotliCompressionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'HEAD' || req.headers['x-no-compression']) {
    next();
    return;
  }

  const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
  const supportsBrotli = /\bbr\b/.test(acceptEncoding);
  const supportsGzip = /\bgzip\b/.test(acceptEncoding);
  if (!supportsBrotli && !supportsGzip) {
    next();
    return;
  }

  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  const chunks: Buffer[] = [];
  let decided = false;
  let shouldCompress = false;

  const decide = (chunk?: Buffer | string, encoding?: BufferEncoding): boolean => {
    if (decided) return shouldCompress;
    decided = true;
    const alreadyEncoded = res.getHeader('Content-Encoding');
    const contentType = String(res.getHeader('Content-Type') || '');
    const cacheControl = String(res.getHeader('Cache-Control') || '');
    const contentLengthHeader = Number(res.getHeader('Content-Length') || 0);
    const chunkLen = chunk ? (Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding)) : 0;

    shouldCompress =
      !alreadyEncoded &&
      !cacheControl.includes('no-transform') &&
      COMPRESSIBLE_CONTENT_TYPE.test(contentType) &&
      (contentLengthHeader >= MIN_COMPRESS_BYTES || chunkLen >= MIN_COMPRESS_BYTES || contentLengthHeader === 0);

    return shouldCompress;
  };

  res.write = function patchedWrite(
    chunk: any,
    encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
    cb?: (error: Error | null | undefined) => void
  ): boolean {
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;

    if (!decide(chunk, encoding)) {
      return originalWrite(chunk, encodingOrCb as any, cb as any);
    }
    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
    }
    if (callback) callback(null);
    return true;
  } as Response['write'];

  res.end = function patchedEnd(
    chunk?: any,
    encodingOrCb?: BufferEncoding | (() => void),
    cb?: () => void
  ): Response {
    const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;

    if (!decide(chunk, encoding)) {
      return originalEnd(chunk, encodingOrCb as any, cb as any);
    }

    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
    }

    const body = Buffer.concat(chunks);
    if (body.length < MIN_COMPRESS_BYTES || res.headersSent) {
      if (!res.headersSent) {
        res.setHeader('Content-Length', String(body.length));
      }
      return originalEnd(body, callback as any);
    }

    const onCompressed = (err: Error | null, compressed: Buffer) => {
      if (err || compressed.length >= body.length) {
        if (!res.headersSent) {
          res.setHeader('Content-Length', String(body.length));
        }
        originalEnd(body, callback as any);
        return;
      }
      if (!res.headersSent) {
        res.setHeader('Content-Encoding', supportsBrotli ? 'br' : 'gzip');
        res.setHeader('Vary', appendVaryAcceptEncoding(String(res.getHeader('Vary') || '')));
        res.setHeader('Content-Length', String(compressed.length));
      }
      originalEnd(compressed, callback as any);
    };

    if (supportsBrotli) {
      zlib.brotliCompress(
        body,
        {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
          },
        },
        onCompressed
      );
    } else {
      zlib.gzip(body, { level: 6 }, onCompressed);
    }
    return res;
  } as Response['end'];

  next();
}

function appendVaryAcceptEncoding(existing: string): string {
  if (!existing) return 'Accept-Encoding';
  if (/accept-encoding/i.test(existing)) return existing;
  return `${existing}, Accept-Encoding`;
}
