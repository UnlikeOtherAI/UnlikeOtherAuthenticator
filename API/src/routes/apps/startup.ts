import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getEnv } from '../../config/env.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import {
  ORG_ACCESS_TOKEN_HEADER,
  parseBearerOrRawToken,
} from '../../middleware/org-role-guard.js';
import { createRateLimiter, normalizeRateLimitIp } from '../../middleware/rate-limiter.js';
import { verifyAccessToken } from '../../services/access-token.service.js';
import { getAppStartup } from '../../services/app-startup.service.js';
import { normalizeDomain } from '../../utils/domain.js';

const appStartupIpLimiter = createRateLimiter({
  limit: 300,
  windowMs: 60 * 1000,
  scope: 'ip',
  keyBuilder: (request) => `apps:startup:ip:${normalizeRateLimitIp(request.ip)}`,
});
const appStartupGlobalLimiter = createRateLimiter({
  limit: 60_000,
  windowMs: 60 * 1000,
  scope: 'global',
  keyBuilder: () => 'apps:startup:global',
});

const PlatformSchema = z.enum(['ios', 'android', 'web', 'macos', 'windows', 'other']);

const QuerySchema = z
  .object({
    config_url: z.string().trim().min(1),
    appIdentifier: z.string().trim().toLowerCase().min(1),
    platform: PlatformSchema,
    versionName: z.string().trim().min(1).optional(),
    versionCode: z.string().trim().min(1).optional(),
    buildNumber: z.string().trim().min(1).optional(),
    userId: z.string().trim().min(1).optional(),
    teamId: z.string().trim().min(1).optional(),
  })
  .strict();

export function registerAppStartupRoute(app: FastifyInstance): void {
  app.get(
    '/apps/startup',
    {
      preHandler: [appStartupIpLimiter, appStartupGlobalLimiter, configVerifier],
    },
    async (request, reply) => {
      const query = QuerySchema.parse(request.query);
      const config = request.config;
      if (!config) throw new Error('missing request.config');

      // Apply per-user/team flag overrides and kill-switch test targeting only when
      // a verified X-UOA-Access-Token for this domain proves the caller's subject.
      // Unauthenticated or mismatched callers silently receive App defaults (apps.md).
      const rawToken = parseBearerOrRawToken(request.headers[ORG_ACCESS_TOKEN_HEADER]);
      let authenticatedUserId: string | undefined;
      let authenticatedTeamId: string | undefined;
      if (rawToken && (query.userId || query.teamId)) {
        try {
          const claims = await verifyAccessToken(rawToken, {
            prisma: request.adminDb,
            requirement: 'enterprise_org_access',
          });
          if (
            normalizeDomain(claims.domain) === normalizeDomain(config.domain) &&
            (!query.userId || claims.userId === query.userId)
          ) {
            authenticatedUserId = claims.userId;
            authenticatedTeamId = query.teamId;
          }
        } catch {
          // Intentionally fall back to anonymous App defaults without adding an error path.
        }
      }

      const response = await getAppStartup(
        {
          domain: config.domain,
          appIdentifier: query.appIdentifier,
          platform: query.platform,
          versionName: query.versionName,
          versionCode: query.versionCode,
          buildNumber: query.buildNumber,
          userId: authenticatedUserId,
          teamId: authenticatedTeamId,
        },
        {
          env: getEnv(),
          prisma: request.adminDb,
        },
      );

      if (rawToken || query.userId || query.teamId) {
        reply.header('Cache-Control', 'private, no-store');
        reply.header('Pragma', 'no-cache');
      }
      reply.status(200).send(response);
    },
  );
}
