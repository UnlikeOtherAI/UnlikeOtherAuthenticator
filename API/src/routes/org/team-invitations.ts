import { declineRecipientTeamInvite } from '../../services/team-invite.service.recipient-decline.js';
import { withInvitationDelivery } from './invitation-delivery.js';
import { memberInvitePermission } from '../../services/team-invite.service.permissions.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { asPrismaClient } from '../../db/tenant-context.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import requireDomainHashAuthForDomainQuery from '../../middleware/domain-hash-auth.js';
import { requireOrgFeatures } from '../../middleware/org-features.js';
import {
  requireOrgBackendOnly,
  requireOrgRole,
} from '../../middleware/org-role-guard.js';
import { createRateLimiter } from '../../middleware/rate-limiter.js';
import { setTenantContextFromRequest } from '../../plugins/tenant-context.plugin.js';
import {
  acceptTeamInviteWithinTransaction,
  createMemberInvite,
  createTeamInvites,
  getTeamInvite,
  listPendingInvitations,
  listTeamInvites,
  resendTeamInvite,
  revokeTeamInvite,
} from '../../services/team-invite.service.js';
import { AppError } from '../../utils/errors.js';
import {
  requireTeamCapability,
  resolveAndAuthorizeTeamOrg,
} from '../../services/team.service.base.js';

import {
  BulkInviteBodySchema,
  MemberInviteBodySchema,
  getInviteIdFromParams,
  getOrgIdFromParams,
  getTeamIdFromParams,
  keyInviteTeamRateLimit,
  orgCaller,
  parseDomainContext,
  parseDomainContextHook,
  parseTeamPendingInvitationsQuery,
  requireVerifiedConfig,
  tenantUserId,
} from './team-route.shared.js';

const AcceptTeamInviteBodySchema = z
  .object({
    userId: z.string().trim().min(1),
  })
  .strict();

/** Invitation history contains PII; resending exercises the same exact-team authority. */
async function requireInvitationManager(
  request: FastifyRequest,
  prisma: Parameters<typeof requireTeamCapability>[0],
): Promise<void> {
  const caller = orgCaller(request);
  const actorUserId = 'actorUserId' in caller ? caller.actorUserId : undefined;
  const org = await resolveAndAuthorizeTeamOrg(prisma, {
    orgId: getOrgIdFromParams(request.params),
    actorUserId,
  });
  await requireTeamCapability(prisma, 'members.manage', {
    orgId: org.id,
    teamId: getTeamIdFromParams(request.params),
    actorUserId,
    config: requireVerifiedConfig(request),
  });
}

export function registerTeamInvitationRoutes(app: FastifyInstance): void {
  app.post(
    '/org/organisations/:orgId/teams/:teamId/invitations',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
        createRateLimiter({
          limit: 20,
          windowMs: 60 * 60 * 1000,
          keyBuilder: keyInviteTeamRateLimit,
        }),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('UNAUTHORIZED', 401, 'MISSING_CONFIG');
      }

      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);

      // `requireOrgRole` selects the caller once: either a user credential
      // (access token or subject assertion) makes this a permission-gated,
      // single-invite call, or the proven domain backend keeps the existing
      // bulk contract. A subject assertion is intentionally a user credential,
      // never an accidental fall-through to backend authority.
      const caller = orgCaller(request);
      if ('actorUserId' in caller) {
        const body = MemberInviteBodySchema.parse(request.body ?? {});

        setTenantContextFromRequest(request, { orgId, userId: caller.actorUserId });
        const result = await withInvitationDelivery(request, (tx, afterCommit) => {
          const tenant = asPrismaClient(tx);
          return createMemberInvite(
            {
              orgId,
              teamId,
              domain,
              config,
              configUrl,
              actorUserId: caller.actorUserId,
              redirectUrl: body.redirectUrl,
              invite: {
                email: body.email, name: body.name, teamRole: body.teamRole,
                clientReference: body.clientReference,
              },
            },
            { prisma: tenant, auditPrisma: tenant, afterCommit },
          );
        },
          async (tx, inviteId) => {
            const invite = await tx.teamInvite.findUniqueOrThrow({ where: { id: inviteId }, select: { teamRole: true } });
            const permission = await memberInvitePermission(asPrismaClient(tx), {
              orgId, teamId, actorUserId: caller.actorUserId, config, teamRole: invite.teamRole,
            });
            if (permission.approvalStatus !== 'NOT_REQUIRED') throw new AppError('FORBIDDEN', 403);
          },
        );

        reply.status(200).send(result);
        return;
      }

      const body = BulkInviteBodySchema.parse(request.body ?? {});

      setTenantContextFromRequest(request, { orgId });
      const result = await withInvitationDelivery(request, (tx, afterCommit) =>
        createTeamInvites(
          {
            orgId,
            teamId,
            domain,
            config,
            configUrl,
            redirectUrl: body.redirectUrl,
            invitedBy: body.invitedBy,
            invites: body.invites,
          },
          { prisma: asPrismaClient(tx), afterCommit },
        ),
        tx => requireInvitationManager(request, asPrismaClient(tx)),
      );

      reply.status(200).send(result);
    },
  );

  app.get(
    '/org/organisations/:orgId/teams/:teamId/member-invitations',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
      ],
    },
    async (request, reply) => {
      const { domain, limit, cursor, direction } = parseTeamPendingInvitationsQuery(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const config = requireVerifiedConfig(request);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const result = await request.withTenantTx(
        (tx) =>
          listPendingInvitations(
            { orgId, teamId, domain, ...orgCaller(request), config, limit, cursor, direction },
            { prisma: asPrismaClient(tx) },
          ),
        { userEpochLock: 'shared' },
      );

      reply.status(200).send(result);
    },
  );

  app.get(
    '/org/organisations/:orgId/teams/:teamId/invitations',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const invites = await request.withTenantTx(
        async (tx) => {
          await requireInvitationManager(request, asPrismaClient(tx));
          return listTeamInvites(
            { orgId, teamId, domain },
            { prisma: asPrismaClient(tx) },
          );
        },
        { userEpochLock: 'shared' },
      );

      reply.status(200).send(invites);
    },
  );

  // Read one invitation by id — the by-id companion to the list above, for a consumer holding an
  // id from a bulk-invite result, the list, or a resend. The list and detail share the same
  // caller and exact-team capability checks, including backend-mode tenant isolation.
  app.get(
    '/org/organisations/:orgId/teams/:teamId/invitations/:inviteId',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const inviteId = getInviteIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const invite = await request.withTenantTx(
        async (tx) => {
          await requireInvitationManager(request, asPrismaClient(tx));
          return getTeamInvite(
            { orgId, teamId, inviteId, domain },
            { prisma: asPrismaClient(tx) },
          );
        },
        { userEpochLock: 'shared' },
      );

      reply.status(200).send(invite);
    },
  );

  app.post(
    '/org/organisations/:orgId/teams/:teamId/invitations/:inviteId/resend',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
        createRateLimiter({
          limit: 20,
          windowMs: 60 * 60 * 1000,
          keyBuilder: keyInviteTeamRateLimit,
        }),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('UNAUTHORIZED', 401, 'MISSING_CONFIG');
      }

      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const inviteId = getInviteIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const invite = await withInvitationDelivery(request, async (tx, afterCommit) => {
        await requireInvitationManager(request, asPrismaClient(tx));
        return resendTeamInvite(
          { orgId, teamId, inviteId, domain, config, configUrl },
          { prisma: asPrismaClient(tx), afterCommit },
        );
      }, tx => requireInvitationManager(request, asPrismaClient(tx)));

      reply.status(200).send(invite);
    },
  );

  app.post(
    '/org/organisations/:orgId/teams/:teamId/invitations/:inviteId/accept',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgBackendOnly(),
        createRateLimiter({
          limit: 20,
          windowMs: 60 * 60 * 1000,
          keyBuilder: keyInviteTeamRateLimit,
        }),
      ],
    },
    async (request, reply) => {
      const config = requireVerifiedConfig(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const inviteId = getInviteIdFromParams(request.params);
      const body = AcceptTeamInviteBodySchema.parse(request.body ?? {});

      setTenantContextFromRequest(request, { orgId });
      const accepted = await request.withTenantTx(async (tx) => {
        const invite = await tx.teamInvite.findUnique({
          where: { id: inviteId },
          select: {
            id: true,
            orgId: true,
            teamId: true,
            org: { select: { domain: true } },
          },
        });
        // The organisation's own domain is deliberately not compared with the
        // calling product's: every client domain is equal, and one organisation
        // is usable from every UOA-integrated product. What binds this call is
        // the exact invitation named in the path, its org/team agreeing with
        // the path, the tenant context the transaction runs under, and the
        // invited address matching the accepting user inside acceptance.
        if (!invite || invite.orgId !== orgId || invite.teamId !== teamId) {
          throw new AppError('BAD_REQUEST', 400);
        }

        return await acceptTeamInviteWithinTransaction({
          prisma: tx,
          teamInviteId: invite.id,
          userId: body.userId,
          config,
          now: new Date(),
        });
      });

      reply.status(200).send({ ok: true, ...accepted });
    },
  );

  app.post(
    '/org/organisations/:orgId/teams/:teamId/invitations/:inviteId/decline',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgBackendOnly(),
        createRateLimiter({
          limit: 20,
          windowMs: 60 * 60 * 1000,
          keyBuilder: keyInviteTeamRateLimit,
        }),
      ],
    },
    async (request, reply) => {
      const config = requireVerifiedConfig(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const inviteId = getInviteIdFromParams(request.params);
      const body = AcceptTeamInviteBodySchema.parse(request.body ?? {});

      setTenantContextFromRequest(request, { orgId });
      await request.withTenantTx(tx => declineRecipientTeamInvite(tx, {
        orgId, teamId, inviteId, userId: body.userId, config,
      }));
      reply.status(200).send({ ok: true, orgId, teamId });
    },
  );

  // Revoke a pending invitation (sent or awaiting approval). Dual-mode via `requireOrgRole()` —
  // the same absent-vs-blank access-token rule as every other `/org/*` guard: a user token makes
  // it a permission-gated user call (org/team owner/admin or the original inviter, enforced in the
  // service), a genuinely absent header selects backend mode (requires the config's
  // `org_features.backend_org_management` opt-in; audited with `actorUserId: null` + `uoa_actor`).
  app.delete(
    '/org/organisations/:orgId/teams/:teamId/invitations/:inviteId',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const orgId = getOrgIdFromParams(request.params);
      const teamId = getTeamIdFromParams(request.params);
      const inviteId = getInviteIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const result = await request.withTenantTx((tx) => {
        const tenant = asPrismaClient(tx);
        return revokeTeamInvite(
          {
            orgId,
            teamId,
            inviteId,
            domain,
            ...orgCaller(request),
            config: requireVerifiedConfig(request),
          },
          { prisma: tenant, auditPrisma: tenant },
        );
      });

      reply.status(200).send(result);
    },
  );
}
