import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

const MIN_COMPRESS_BYTES = 1024;
const BROTLI_DYNAMIC_OPTIONS = {
  params: {
    [constants.BROTLI_PARAM_QUALITY]: 4,
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
  },
};
const GZIP_DYNAMIC_OPTIONS = { level: 6 };

function isCompressibleContentType(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const semi = raw.indexOf(';');
  const mime = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime === 'image/svg+xml' ||
    mime.startsWith('text/') ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  );
}

/** Negotiate br > gzip from Accept-Encoding, honoring explicit q=0 refusals. */
export function selectResponseEncoding(acceptEncoding: unknown): 'br' | 'gzip' | null {
  if (typeof acceptEncoding !== 'string' || !acceptEncoding) return null;
  const header = acceptEncoding.toLowerCase();
  let allowBr = false;
  let allowGzip = false;
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const semi = trimmed.indexOf(';');
    const enc = (semi === -1 ? trimmed : trimmed.slice(0, semi)).trim();
    let q = 1;
    if (semi !== -1) {
      const qMatch = trimmed.slice(semi + 1).match(/q\s*=\s*([0-9.]+)/);
      if (qMatch) q = Number(qMatch[1]);
    }
    if (q <= 0) continue;
    if (enc === 'br') allowBr = true;
    else if (enc === 'gzip') allowGzip = true;
  }
  if (allowBr) return 'br';
  if (allowGzip) return 'gzip';
  return null;
}

function appendVaryAcceptEncoding(existing: unknown): string {
  if (typeof existing !== 'string' || !existing.trim()) return 'Accept-Encoding';
  const parts = existing.split(',').map((p) => p.trim());
  if (parts.some((p) => p.toLowerCase() === 'accept-encoding' || p === '*')) return existing;
  return `${existing}, Accept-Encoding`;
}

/**
 * Zero-dependency HTTP compression plugin using built-in `node:zlib`.
 * Uses a synchronous callback `onSend` hook (never `async`) so Fastify 5
 * route handlers that call `reply.send(...)` without `return reply` cannot hit
 * the microtask double-send race.
 */
const compressionPlugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('onSend', (request, reply, payload, done) => {
    if (
      request.method === 'HEAD' ||
      reply.statusCode === 204 ||
      reply.statusCode === 304 ||
      reply.getHeader('content-encoding') !== undefined ||
      payload === null ||
      payload === undefined
    ) {
      done(null, payload);
      return;
    }

    const isBuffer = Buffer.isBuffer(payload);
    if (!isBuffer && typeof payload !== 'string') {
      done(null, payload);
      return;
    }

    if (!isCompressibleContentType(reply.getHeader('content-type'))) {
      done(null, payload);
      return;
    }

    const rawBytes = isBuffer ? payload.byteLength : Buffer.byteLength(payload, 'utf8');
    if (rawBytes < MIN_COMPRESS_BYTES) {
      done(null, payload);
      return;
    }

    reply.header('Vary', appendVaryAcceptEncoding(reply.getHeader('vary')));

    const encoding = selectResponseEncoding(request.headers['accept-encoding']);
    if (!encoding) {
      done(null, payload);
      return;
    }

    const input = isBuffer ? payload : Buffer.from(payload, 'utf8');
    const compressed =
      encoding === 'br'
        ? brotliCompressSync(input, BROTLI_DYNAMIC_OPTIONS)
        : gzipSync(input, GZIP_DYNAMIC_OPTIONS);

    if (compressed.byteLength >= input.byteLength) {
      done(null, payload);
      return;
    }

    reply.removeHeader('content-length');
    reply.header('Content-Encoding', encoding);
    done(null, compressed);
  });
};

export default fp(compressionPlugin, { name: 'uoa-compression' });
