import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getEnv } from '../../config/env.js';
import { isPlatformSuperuser, nativeIsPlatformSuperuser } from '../../services/domain-role.service.js';
import { requireDomainHashAuthForDomainQuery } from '../../middleware/domain-hash-auth.js';
import { requireOrgFeaturesEnabled } from '../../middleware/org-features.js';
import { resolveOrgUserClaims } from '../../middleware/org-role-guard.js';
import { runWithRequestAdminTransaction, setTenantContextFromRequest } from '../../plugins/tenant-context.plugin.js';
import {
  agentGrantOrgContext, getActiveClientOrgContext,
  getUserOrgContext,
} from '../../services/org-context.service.js';
import {
  buildSidebarPendingInvites,
  buildSidebarTeams,
} from '../../services/team-directory.service.js';
import { resolveProductTeamPolicy } from '../../services/product-team-policy.service.js';
import { AppError } from '../../utils/errors.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { memberAvatarImageUrl } from '../../services/organisation.service.base.js';
import { admitAgentGrantAssertion } from '../../services/agent-connection-grant-policy.service.js';
import { assuranceValidationAnswer } from '../../services/confidential-assurance-validation.service.js';
import { validateSessionAssurance } from '../../services/session-assurance.service.js';
import {
  assertTenantEffectAuthority,
  nativeAssertTenantEffectAuthority,
} from '../../services/tenant-effect-authority.service.js';
import { tryFastGetOrgMe } from '../../services/org-me-fast.service.js';
import { assertVerifiedDomainMatchesQuery, normalizeDomain } from './domain-context.js';

const QuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1),
  })
  .strict();

export function registerOrgMeRoute(app: FastifyInstance): void {
  app.get(
    '/org/me',
    {
      preHandler: [requireDomainHashAuthForDomainQuery, configVerifier, requireOrgFeaturesEnabled],
    },
    async (request, reply) => {
      const { domain } = QuerySchema.parse(request.query);
      const normalizedDomain = normalizeDomain(domain);
      assertVerifiedDomainMatchesQuery(request, normalizedDomain);

      // Same resolver as every user-mode `/org/*` route.  In particular a
      // product can use its one-minute subject assertion to read current role
      // context without retaining a UOA user token; the assertion path
      // re-resolves its exact ACTIVE org/team membership before returning.
      const claims = await resolveOrgUserClaims(request);
      if (normalizeDomain(claims.domain) !== normalizedDomain) {
        throw new AppError('FORBIDDEN', 403, 'ACCESS_TOKEN_DOMAIN_MISMATCH');
      }

      const config = request.config;
      if (!config) {
        throw new AppError('UNAUTHORIZED', 401, 'MISSING_CONFIG');
      }

      request.accessTokenClaims = claims;
      setTenantContextFromRequest(request, { orgId: null, userId: claims.userId });

      // This bootstrap projection spans tenant membership, platform roles, product policy
      // and the caller's own invitations. Pin authority and every read on ONE admin connection:
      // an app transaction holding the shared epoch while requesting a second pool can cycle
      // with admin writers waiting for that epoch. See row-level-security.md §10.15.
      const { org, self, systemAdmin, assurance } = await runWithRequestAdminTransaction(request, async (prisma) => {
        const hasDatabase = Boolean(getEnv().DATABASE_URL);
        if (
          hasDatabase &&
          !claims.agentGrant &&
          request.domainAuthClientId &&
          request.domainAuthClientDomainId &&
          assertTenantEffectAuthority === nativeAssertTenantEffectAuthority &&
          isPlatformSuperuser === nativeIsPlatformSuperuser
        ) {
          const fast = await tryFastGetOrgMe(prisma, {
            userId: claims.userId,
            tokenVersion: claims.tokenVersion,
            domain: normalizedDomain,
            domainAuthClientId: request.domainAuthClientId,
            domainAuthClientDomainId: request.domainAuthClientDomainId,
            assuranceId: claims.assuranceId,
            selectedOrgId: claims.active?.orgId ?? claims.org?.org_id,
            selectedTeamId: claims.active?.teamId,
            claimOrgId: claims.org?.org_id,
            groupsEnabled: Boolean(config.org_features?.groups_enabled),
          });
          if (fast.handled) return fast.result;
        }
        let proof: Awaited<ReturnType<typeof validateSessionAssurance>> | undefined;
        if (hasDatabase) {
          const context = request.tenantContext;
          if (!context) throw new Error('Organisation authority read requires tenantContext');
          await assertTenantEffectAuthority(request, context, prisma, prisma, { userEpochLock: 'shared' });
          // A proof or agent grant checked before acquiring this connection may have been revoked while queued.
          const [validatedProof] = await Promise.all([
            claims.assuranceId
              ? validateSessionAssurance({
                  id: claims.assuranceId, userId: claims.userId, credentialEpoch: claims.tokenVersion,
                  clientDomain: normalizedDomain, orgId: claims.active?.orgId ?? claims.org?.org_id,
                  teamId: claims.active?.teamId,
                }, prisma)
              : Promise.resolve(undefined),
            claims.agentGrant?.id && claims.active
              ? admitAgentGrantAssertion({
                  handle: claims.agentGrant.id,
                  sourceDomain: normalizedDomain,
                  subjectId: claims.userId,
                  orgId: claims.active.orgId,
                  teamId: claims.active.teamId,
                  tokenVersion: claims.tokenVersion,
                  twoFaEnabled: config['2fa_enabled'] === true,
                  lock: true,
                }, prisma)
              : Promise.resolve(undefined),
          ]);
          proof = validatedProof;
        }

        // Run independent post-authority reads in one parallel wave on this pinned admin tx:
        // domain role (for assurance), platform superuser, same-domain org context, product team
        // policy, and self identity.
        const [assuranceDomainRole, systemAdmin, initialContext, self, prefetchedPolicy] = await Promise.all([
          proof
            ? prisma.domainRole.findUnique({
                where: { domain_userId: { domain: normalizedDomain, userId: claims.userId } },
                select: { role: true },
              })
            : Promise.resolve(null),
          !claims.agentGrant && hasDatabase
            ? isPlatformSuperuser({ userId: claims.userId, prisma })
            : Promise.resolve(false),
          // Prefer the org the token is actually scoped to. A user can hold ACTIVE memberships in
          // several organisations, and "the first active membership on this domain" would answer
          // with a different org than every `/org/organisations/:orgId/**` call the same token can
          // make — the sidebar and the surface it links to would disagree.
          getUserOrgContext(
            {
              userId: claims.userId,
              domain: normalizedDomain,
              config,
              assuranceId: claims.assuranceId,
              agentGrant: claims.agentGrant,
              ...(proof ? { prevalidatedAssurance: proof } : {}),
              ...(claims.org?.org_id ? { orgId: claims.org.org_id } : {}),
            },
            { prisma },
          ),
          prisma.user.findUniqueOrThrow({
            where: { id: claims.userId },
            select: { id: true, name: true, email: true, userKey: true, lifecycleStatus: true },
          }),
          !claims.agentGrant
            ? resolveProductTeamPolicy({ domain: normalizedDomain }, { prisma })
            : Promise.resolve(undefined),
        ]);
        if (self.lifecycleStatus !== 'ACTIVE') throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
        // The proof this read just validated, in the words `POST /org/assurance/validate` uses,
        // so a product that needs both answers asks once. That route also requires the person's
        // role on this domain; without one the block is left out and the product asks there.
        const assurance = proof && assuranceDomainRole
          ? { ...assuranceValidationAnswer(proof), org_id: proof.orgId, team_id: proof.teamId }
          : undefined;
        let context = initialContext;

        // A recognized product can issue an exact team-scoped token for an organisation
        // owned by another product domain. Keep the legacy singular org block complete by
        // resolving that selected organisation live through the same server-owned product-policy
        // gate used at token issuance; never synthesize an org from an arbitrary directory row.
        const selectedOrgId = claims.active?.orgId ?? claims.org?.org_id;
        if (!context && selectedOrgId) {
          context = await getActiveClientOrgContext(
            {
              userId: claims.userId,
              domain: normalizedDomain,
              orgId: selectedOrgId,
              ...(claims.assuranceId ? { assuranceId: claims.assuranceId } : {}),
              ...(claims.agentGrant ? { agentGrant: claims.agentGrant } : {}),
              ...(proof ? { prevalidatedAssurance: proof } : {}),
              groupsEnabled: config.org_features?.groups_enabled,
            },
            { prisma, policyPrisma: prisma, crossProductPrisma: prisma },
          );
        }

        if (claims.agentGrant) {
          const teamId = claims.active?.teamId;
          if (!teamId || !context || !context.teams.includes(teamId)) {
            throw new AppError('FORBIDDEN', 403, 'INSUFFICIENT_ORG_ROLE');
          }
          context = agentGrantOrgContext(context, teamId);
        }
        const sidebar = context && !claims.agentGrant;
        const teamPolicy = sidebar ? prefetchedPolicy : undefined;
        const [teamDirectory, pendingInvites] = sidebar ? await Promise.all([
          buildSidebarTeams(
            { userId: claims.userId, domain: normalizedDomain },
            { prisma, crossProductPrisma: prisma, policy: teamPolicy },
          ),
          buildSidebarPendingInvites(
            { userId: claims.userId, domain: normalizedDomain },
            {
              prisma, invitePrisma: prisma, policy: teamPolicy,
              ...(self.userKey !== undefined ? { callerUser: { email: self.email, userKey: self.userKey } } : {}),
            },
          ),
        ]) : [[], []];

        return { org: context ? { ...context, team_directory: teamDirectory, pending_invites: pendingInvites } : null,
          self, systemAdmin, assurance };
      });
      const response: { ok: true; system_admin: boolean; org?: typeof org; assurance?: typeof assurance; self_identity: {
        subject: string; display_name: string | null; email: string | null; avatar_image_url: string;
      } } = {
        ok: true,
        system_admin: systemAdmin,
        self_identity: { subject: self.id, display_name: self.name, email: self.email,
          avatar_image_url: memberAvatarImageUrl(normalizedDomain, self.id) },
      };
      if (org) response.org = org;
      if (assurance) response.assurance = assurance;

      reply.header('Cache-Control', 'private, no-store').status(200).send(response);
    },
  );
}
