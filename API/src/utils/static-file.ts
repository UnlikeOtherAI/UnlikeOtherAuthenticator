import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { selectResponseEncoding } from '../plugins/compression.plugin.js';
import { AppError } from './errors.js';

export type StaticAsset = {
  body: Buffer;
  contentType: string;
  etag: string;
  br?: Buffer;
  gz?: Buffer;
};

const MAX_STATIC_CACHE_ENTRIES = 128;
const MIN_PRECOMPRESS_BYTES = 512;
const BROTLI_STATIC_OPTIONS = {
  params: {
    [constants.BROTLI_PARAM_QUALITY]: 6,
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
  },
};
const GZIP_STATIC_OPTIONS = { level: 6 };

const staticAssetCache = new Map<string, StaticAsset>();

export function contentTypeForPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.map':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.ico':
      return 'image/x-icon';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

function isPrecompressibleType(contentType: string): boolean {
  return (
    contentType.startsWith('text/') ||
    contentType.startsWith('application/javascript') ||
    contentType.startsWith('application/json') ||
    contentType.startsWith('image/svg+xml')
  );
}

function buildStaticAsset(body: Buffer, contentType: string): StaticAsset {
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
  const asset: StaticAsset = { body, contentType, etag };
  if (body.byteLength >= MIN_PRECOMPRESS_BYTES && isPrecompressibleType(contentType)) {
    const br = brotliCompressSync(body, BROTLI_STATIC_OPTIONS);
    if (br.byteLength < body.byteLength) asset.br = br;
    const gz = gzipSync(body, GZIP_STATIC_OPTIONS);
    if (gz.byteLength < body.byteLength) asset.gz = gz;
  }
  return asset;
}

export async function readStaticFileUnderRoot(params: {
  rootDir: string;
  relativePath: string;
}): Promise<StaticAsset> {
  const rootDir = path.resolve(params.rootDir);
  const rel = params.relativePath.replace(/^\/+/, '');
  const normalized = path.normalize(rel);
  if (!normalized || normalized.startsWith('..') || normalized.includes(`..${path.sep}`)) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const abs = path.resolve(rootDir, normalized);
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (!abs.startsWith(rootPrefix)) {
    throw new AppError('BAD_REQUEST', 400);
  }

  const useCache = process.env.NODE_ENV !== 'test';
  if (useCache) {
    const cached = staticAssetCache.get(abs);
    if (cached) return cached;
  }

  let body: Buffer;
  try {
    body = await readFile(abs);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') throw new AppError('NOT_FOUND', 404);
    throw new AppError('INTERNAL', 500);
  }

  const asset = buildStaticAsset(body, contentTypeForPath(abs));
  if (useCache) {
    if (staticAssetCache.size >= MAX_STATIC_CACHE_ENTRIES) {
      const oldest = staticAssetCache.keys().next().value;
      if (oldest !== undefined) staticAssetCache.delete(oldest);
    }
    staticAssetCache.set(abs, asset);
  }
  return asset;
}

export function sendCachedStaticAsset(
  request: FastifyRequest,
  reply: FastifyReply,
  asset: StaticAsset,
  cacheControl: string,
): void {
  reply.header('Cache-Control', cacheControl);
  reply.header('ETag', asset.etag);
  if (asset.br || asset.gz) {
    reply.header('Vary', 'Accept-Encoding');
  }

  const ifNoneMatch = request.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(asset.etag)) {
    reply.status(304).send();
    return;
  }

  const encoding =
    request.method === 'HEAD' ? null : selectResponseEncoding(request.headers['accept-encoding']);
  if (encoding === 'br' && asset.br) {
    reply.header('Content-Encoding', 'br');
    reply.type(asset.contentType).status(200).send(asset.br);
    return;
  }
  if (encoding === 'gzip' && asset.gz) {
    reply.header('Content-Encoding', 'gzip');
    reply.type(asset.contentType).status(200).send(asset.gz);
    return;
  }

  reply.type(asset.contentType).status(200).send(asset.body);
}
