import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import type { ClientConfig } from '../../services/config.service.js';
import {
  BCP47_LANGUAGE_TAG_PATTERN,
  getAuthUiTranslations,
} from '../../services/translation.service.js';
import { AppError } from '../../utils/errors.js';
import { configFetchRateLimiter } from '../auth/rate-limit-keys.js';

const ParamsSchema = z.object({
  language: z.string().trim().min(1).max(32).regex(BCP47_LANGUAGE_TAG_PATTERN),
});

function allowedLanguagesFromConfig(config: ClientConfig): string[] {
  const raw = config.language_config;
  if (typeof raw === 'string') return [raw.trim()].filter(Boolean);
  if (Array.isArray(raw)) return raw.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
  return ['en'];
}

const serializedTranslationCache = new WeakMap<Record<string, string>, { body: Buffer; etag: string }>();

function serializeTranslations(translations: Record<string, string>): { body: Buffer; etag: string } {
  const cached = serializedTranslationCache.get(translations);
  if (cached) return cached;
  const body = Buffer.from(JSON.stringify(translations), 'utf8');
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
  const entry = { body, etag };
  serializedTranslationCache.set(translations, entry);
  return entry;
}

export function registerI18nGetRoute(app: FastifyInstance): void {
  // Auth UI i18n: serve a complete translation file for the requested language, generating
  // it via AI and caching permanently when missing.
  app.get(
    '/i18n/:language',
    {
      preHandler: [configFetchRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const { language } = ParamsSchema.parse(request.params);
      const config = request.config;
      if (!config) throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');

      const allowed = allowedLanguagesFromConfig(config);
      if (!allowed.includes(language)) {
        throw new AppError('BAD_REQUEST', 400);
      }

      const translations = await getAuthUiTranslations({ language });
      const { body, etag } = serializeTranslations(translations);
      reply.header('Cache-Control', 'public, max-age=86400');
      reply.header('ETag', etag);
      const ifNoneMatch = request.headers['if-none-match'];
      if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(etag)) {
        reply.status(304).send();
        return;
      }
      reply.type('application/json; charset=utf-8').status(200).send(body);
    },
  );
}
