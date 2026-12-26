import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { asPrismaClient } from '../../db/tenant-context.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import requireDomainHashAuthForDomainQuery from '../../middleware/domain-hash-auth.js';
import { setTenantContextFromRequest, runWithOrgAdminEffectTransaction } from '../../plugins/tenant-context.plugin.js';
import {
  listOrganisationMembers,
  addOrganisationMember,
  changeOrganisationMemberRole,
  removeOrganisationMember,
} from '../../services/organisation.service.members.js';
import { listMemberTeamAccess } from '../../services/member-team-access.service.js';
import { transferOrganisationOwnership } from '../../services/organisation.service.ownership.js';
import {
  deactivateOrganisationMember,
  reactivateOrganisationMember,
} from '../../services/organisation.service.lifecycle.js';
import { createRateLimiter } from '../../middleware/rate-limiter.js';
import { requireOrgFeatures } from '../../middleware/org-features.js';
import { requireOrgRole } from '../../middleware/org-role-guard.js';
import {
  AddMemberBodySchema,
  SetRoleBodySchema,
  getOrgIdFromParams,
  getUserIdFromParams,
  keyAddMemberRateLimit,
  orgCaller,
  parseDomainContext,
  parseDomainContextHook,
  parseMembersListQuery,
  parseTransferOwnershipBody,
  requireVerifiedConfig,
  tenantUserId,
} from './organisation-route.shared.js';

// Organisation member management routes, split out of organisations.ts (which covers org
// CRUD only) to keep both files under the project's 500-line limit.
export function registerOrganisationMemberRoutes(app: FastifyInstance) {
  app.get(
    '/org/organisations/:orgId/members',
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
      const { domain, limit, cursor, direction, status } = parseMembersListQuery(request);
      const orgId = getOrgIdFromParams(request.params);
      const config = requireVerifiedConfig(request);

      setTenantContextFromRequest(request, { orgId });
      const members = await request.withTenantTx(
        (tx) =>
          listOrganisationMembers(
            { orgId, domain, ...orgCaller(request), config, limit, cursor, direction, status },
            { prisma: asPrismaClient(tx) },
          ),
        { userEpochLock: 'shared' },
      );

      reply.status(200).send(members);
    },
  );

  const memberTeamAccessOptions = {
    preValidation: [
      requireDomainHashAuthForDomainQuery(),
      configVerifier,
      parseDomainContextHook,
      requireOrgFeatures,
      requireOrgRole(),
    ],
  };

  const listMemberTeamAccessRoute = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const { domain } = parseDomainContext(request);
    const orgId = getOrgIdFromParams(request.params);
    const userId = getUserIdFromParams(request.params);
    const config = requireVerifiedConfig(request);

    setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
    const result = await request.withTenantTx(
      (tx) =>
        listMemberTeamAccess(
          { orgId, domain, ...orgCaller(request), userId, config },
          { prisma: asPrismaClient(tx) },
        ),
      { userEpochLock: 'shared' },
    );

    reply.status(200).send(result);
  };

  app.get(
    '/org/organisations/:orgId/members/:userId/teams',
    memberTeamAccessOptions,
    listMemberTeamAccessRoute,
  );

  // The name this route shipped under, before the vocabulary settled on
  // "team". It stays registered so a relying product can be deployed before or
  // after this one rather than in lock-step. Remove it once no caller asks.
  app.get(
    '/org/organisations/:orgId/members/:userId/workspaces',
    memberTeamAccessOptions,
    listMemberTeamAccessRoute,
  );

  app.post(
    '/org/organisations/:orgId/members',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
        createRateLimiter({
          limit: 100,
          windowMs: 60 * 60 * 1000,
          keyBuilder: keyAddMemberRateLimit,
        }),
      ],
    },
    async (request, reply) => {
      const { domain } = parseDomainContext(request);
      const config = requireVerifiedConfig(request);

      const orgId = getOrgIdFromParams(request.params);
      const { userId, role } = AddMemberBodySchema.parse(request.body ?? {});

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const member = await request.withTenantTx((tx) => {
        const tenant = asPrismaClient(tx);
        return addOrganisationMember(
          {
            orgId,
            domain,
            ...orgCaller(request),
            userId,
            role: role ?? 'member',
            config,
          },
          { prisma: tenant, auditPrisma: tenant },
        );
      });

      reply.status(200).send(member);
    },
  );

  app.put(
    '/org/organisations/:orgId/members/:userId',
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
      const config = requireVerifiedConfig(request);

      const orgId = getOrgIdFromParams(request.params);
      const userId = getUserIdFromParams(request.params);
      const { role } = SetRoleBodySchema.parse(request.body ?? {});

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      const member = await runWithOrgAdminEffectTransaction(request, (tx) => {
        const adminTx = asPrismaClient(tx);
        return changeOrganisationMemberRole(
          {
            orgId,
            domain,
            ...orgCaller(request),
            userId,
            role,
            config,
          },
          { prisma: adminTx, auditPrisma: adminTx },
        );
      });

      reply.status(200).send(member);
    },
  );

  app.delete(
    '/org/organisations/:orgId/members/:userId',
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
      const config = requireVerifiedConfig(request);
      const orgId = getOrgIdFromParams(request.params);
      const userId = getUserIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId });
      await runWithOrgAdminEffectTransaction(request, tx => removeOrganisationMember(
        { orgId, domain, ...orgCaller(request), userId, config },
        { prisma: tx },
      ));

      reply.status(200).send({ ok: true });
    },
  );

  app.post(
    '/org/organisations/:orgId/members/:userId/deactivate',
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
      const config = requireVerifiedConfig(request);
      const orgId = getOrgIdFromParams(request.params);
      const userId = getUserIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId });
      await runWithOrgAdminEffectTransaction(request, tx => deactivateOrganisationMember(
        { orgId, domain, ...orgCaller(request), userId, config },
        { prisma: tx },
      ));

      reply.status(200).send({ ok: true });
    },
  );

  app.post(
    '/org/organisations/:orgId/members/:userId/reactivate',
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
      const config = requireVerifiedConfig(request);
      const orgId = getOrgIdFromParams(request.params);
      const userId = getUserIdFromParams(request.params);

      setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
      await runWithOrgAdminEffectTransaction(request, (tx) =>
        reactivateOrganisationMember(
          { orgId, domain, ...orgCaller(request), userId, config },
          { prisma: tx },
        ),
      );

      reply.status(200).send({ ok: true });
    },
  );

  const transferOwnershipHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const { domain } = parseDomainContext(request);
    const config = requireVerifiedConfig(request);
    const orgId = getOrgIdFromParams(request.params);
    const { newOwnerId, previousOwnerRole } = parseTransferOwnershipBody(
      (request.body ?? {}) as Record<string, unknown>,
    );

    setTenantContextFromRequest(request, { orgId, userId: tenantUserId(request) });
    const org = await runWithOrgAdminEffectTransaction(request, (tx) =>
        transferOrganisationOwnership(
        { orgId, domain, ...orgCaller(request), newOwnerId, previousOwnerRole, config },
        { prisma: asPrismaClient(tx) },
      ),
    );

    reply.status(200).send(org);
  };

  app.post(
    '/org/organisations/:orgId/transfer-ownership',
    {
      preValidation: [
        requireDomainHashAuthForDomainQuery(),
        configVerifier,
        parseDomainContextHook,
        requireOrgFeatures,
        requireOrgRole(),
      ],
    },
    transferOwnershipHandler,
  );
}
