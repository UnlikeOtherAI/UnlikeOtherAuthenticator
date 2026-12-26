import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { LOGIN_SESSION_AUDIENCE } from '../../config/constants.js';
import { requireEnv } from '../../config/env.js';
import { runInTransaction } from '../../db/tenant-context.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { createRateLimiter } from '../../middleware/rate-limiter.js';
import { lockAndAssertAuthenticationEpochShared } from '../../services/authentication-epoch.service.js';
import { assertIndependentChooserMutation } from '../../services/authentication-evidence.service.js';
import { assertLoginOrganization } from '../../services/login-organization.service.js';
import { verifyLoginSession } from '../../services/login-session.service.js';
import { activeAuthorityUserWhere } from '../../services/organisation-team-authority.service.js';
import { resolveProductTeamPolicy } from '../../services/product-team-policy.service.js';
import { configRoleHoldsCapability } from '../../services/role-grants.js';
import {
  checkOrgSlugAvailability,
  checkTeamSlugAvailability,
} from '../../services/team-hostname.service.js';
import { normalizeDomain } from '../../utils/domain.js';
import { AppError } from '../../utils/errors.js';

/**
 * `POST /auth/slug-available` — the address field's availability check, for the
 * hosted chooser.
 *
 * A separate route from `/domain/slug-available` because the chooser renders in
 * a popup that holds no domain-hash bearer; the only credential it has is the
 * short-lived login capability it is already using to create a team. That
 * capability is *verified* here and never consumed — this is a read the field
 * makes repeatedly while somebody types, and consuming the token would end
 * their session on the first keystroke.
 *
 * Nothing is revealed that the chooser does not already hold: an `org_id` must
 * be one the server itself listed in `creatable_orgs`, and the answer is a
 * yes/no about a label inside it.
 */

const BodySchema = z
  .object({
    login_token: z.string().min(1).max(4096),
    slug: z.string().trim().min(1).max(63),
    // Present for a team address, absent for a new organisation's own address.
    org_id: z.string().min(1).max(64).optional(),
  })
  .strict();

const QuerySchema = z.object({ config_url: z.string().min(1).max(2048) }).strict();

// Typing an address is bursty by nature, so the budget is generous but bounded:
// the field debounces to roughly one call per pause, not one per character.
const slugAvailabilityRateLimiter = createRateLimiter({
  limit: 120,
  windowMs: 60 * 1000,
  keyBuilder: (request: FastifyRequest) => `auth-slug-available:ip:${request.ip || 'unknown'}`,
});

export function registerAuthSlugAvailableRoute(app: FastifyInstance): void {
  app.post(
    '/auth/slug-available',
    { preHandler: [slugAvailabilityRateLimiter, configVerifier] },
    async (request, reply) => {
      const { login_token, slug, org_id } = BodySchema.parse(request.body);
      QuerySchema.parse(request.query);

      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');

      const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
      // Verified, deliberately not consumed.
      const session = await verifyLoginSession({ prisma: request.adminDb,
        token: login_token,
        config,
        configUrl,
        sharedSecret: SHARED_SECRET,
        audience: LOGIN_SESSION_AUDIENCE,
      });

      const reservedLabels = config.hostnames?.reserved_labels;

      const result = await runInTransaction(request.adminDb, async (tx) => {
        await lockAndAssertAuthenticationEpochShared(
          {
            userId: session.userId,
            domain: session.domain,
            credentialEpoch: session.credentialEpoch,
          },
          { prisma: tx },
        );
        await assertIndependentChooserMutation(session, tx);

        if (org_id) {
          if (!config.org_features?.enabled || !config.org_features.allow_user_create_team) {
            throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
          }
          assertLoginOrganization(config, org_id);
          const policy = await resolveProductTeamPolicy({ domain: config.domain }, { prisma: tx });
          const membership = await tx.orgMember.findFirst({
            where: {
              orgId: org_id,
              userId: session.userId,
              status: 'ACTIVE',
              user: activeAuthorityUserWhere(),
              org: {
                lifecycleStatus: 'ACTIVE',
                ...(policy.scope === 'all_active_memberships' ? {} : { domain: normalizeDomain(config.domain) }),
              },
            },
            select: { role: true, org: { select: { ownerId: true } } },
          });
          const effectiveRole = membership?.org.ownerId === session.userId ? 'owner' : membership?.role;
          if (!membership || !configRoleHoldsCapability(config, 'org', effectiveRole, 'teams.manage')) {
            throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
          }
          return checkTeamSlugAvailability({ orgId: org_id, slug, reservedLabels }, { prisma: tx });
        }

        if (!config.org_features?.enabled || !config.org_features.allow_user_create_org) {
          throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
        }
        return checkOrgSlugAvailability({ domain: config.domain, slug, reservedLabels }, { prisma: tx });
      });

      reply.status(200).send({ ok: true, ...result });
    },
  );
}
