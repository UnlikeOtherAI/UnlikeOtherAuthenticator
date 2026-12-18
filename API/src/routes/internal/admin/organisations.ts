import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import { z } from 'zod';

import { setTeamInferenceAccess } from '../../../services/team-nessie-inference.service.js';
import { requireAdminSuperuser } from '../../../middleware/admin-superuser.js';
import {
  createAdminOrganisation,
  updateAdminOrganisation,
  updateAdminOrganisationMemberRole,
  updateAdminTeam,
} from '../../../services/internal-admin.service.js';
import type { OrgActorProvenance } from '../../../services/org-audit-log.service.js';
import { deleteOrganisation } from '../../../services/organisation.service.organisation.js';
import { parseOrganisationTwoFaPolicyInput } from '../../../services/twofactor-policy.service.js';
import { normalizeDomain } from '../../../utils/domain.js';
import { AppError } from '../../../utils/errors.js';

const OrgParamsSchema = z.object({ orgId: z.string().trim().min(1) });
const OrgMemberParamsSchema = z.object({
  orgId: z.string().trim().min(1),
  userId: z.string().trim().min(1),
});
const OrgMemberRoleUpdateSchema = z.object({ role: z.enum(['member', 'admin']) }).strict();
const TeamParamsSchema = z.object({
  orgId: z.string().trim().min(1),
  teamId: z.string().trim().min(1),
});
const LoginRestrictionsSchema = z
  .object({
    allowed_email_domains: z.array(z.string()).max(50).optional(),
    allowed_emails: z.array(z.string()).max(200).optional(),
  })
  .strict();
const OrganisationUpdateSchema = LoginRestrictionsSchema.extend({
  twoFaPolicy: z.enum(['inherit', 'off', 'optional', 'required']).optional(),
}).strict();
const TeamUpdateSchema = LoginRestrictionsSchema.extend({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
}).strict();
const CreateOrganisationSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    domain: z.string().trim().min(3).transform(normalizeDomain),
    owner_email: z.string().trim().email(),
    allowed_email_domains: z.array(z.string()).max(50).optional(),
    allowed_emails: z.array(z.string()).max(200).optional(),
  })
  .strict();

const objectSchema = { type: 'object', additionalProperties: true } as const;
const nullableObjectSchema = { anyOf: [objectSchema, { type: 'null' }] } as const;

function adminRoute(responseSchema: Record<string, unknown>): RouteShorthandOptions {
  return {
    preHandler: [requireAdminSuperuser],
    schema: { response: { 200: responseSchema } },
  };
}

function requireActorEmail(request: { adminAccessTokenClaims?: { email: string } }): string {
  const email = request.adminAccessTokenClaims?.email;
  if (!email) throw new AppError('INTERNAL', 500, 'MISSING_ADMIN_CLAIMS');
  return email;
}

function requireAdminActor(request: {
  adminAccessTokenClaims?: { userId: string; email: string };
}): Extract<OrgActorProvenance, { via: 'admin_superuser' }> {
  const claims = request.adminAccessTokenClaims;
  if (!claims) throw new AppError('INTERNAL', 500, 'MISSING_ADMIN_CLAIMS');
  return {
    via: 'admin_superuser',
    userId: claims.userId,
    email: claims.email,
  };
}

function requireAdminLifecycleActor(request: {
  adminAccessTokenClaims?: { userId: string; email: string; tokenVersion: number };
}): Extract<OrgActorProvenance, { via: 'admin_superuser' }> & { tokenVersion: number } {
  const claims = request.adminAccessTokenClaims;
  if (!claims) throw new AppError('INTERNAL', 500, 'MISSING_ADMIN_CLAIMS');
  return {
    via: 'admin_superuser',
    userId: claims.userId,
    email: claims.email,
    tokenVersion: claims.tokenVersion,
  };
}

export function registerInternalAdminOrganisationRoutes(app: FastifyInstance): void {
  app.patch('/internal/admin/organisations/:orgId/teams/:teamId/nessie-inference',
    adminRoute(objectSchema), async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const claims = request.adminAccessTokenClaims;
      if (!claims) throw new AppError('UNAUTHORIZED', 401);
      const { allowed } = z.object({ allowed: z.boolean() }).strict().parse(request.body);
      return setTeamInferenceAccess({ ...TeamParamsSchema.parse(request.params), allowed,
        actor: { userId: claims.userId, tokenVersion: claims.tokenVersion } });
    });
  app.post('/internal/admin/organisations', adminRoute(objectSchema), async (request) => {
    const body = CreateOrganisationSchema.parse(request.body);
    return createAdminOrganisation({
      name: body.name,
      domain: body.domain,
      ownerEmail: body.owner_email,
      allowedEmailDomains: body.allowed_email_domains,
      allowedEmails: body.allowed_emails,
    });
  });

  app.patch(
    '/internal/admin/organisations/:orgId',
    adminRoute(nullableObjectSchema),
    async (request) => {
      const { orgId } = OrgParamsSchema.parse(request.params);
      const body = OrganisationUpdateSchema.parse(request.body);
      return updateAdminOrganisation(orgId, {
        allowedEmailDomains: body.allowed_email_domains,
        allowedEmails: body.allowed_emails,
        twoFaPolicy:
          body.twoFaPolicy === undefined
            ? undefined
            : parseOrganisationTwoFaPolicyInput(body.twoFaPolicy),
        actorEmail: requireActorEmail(request),
      });
    },
  );

  app.delete(
    '/internal/admin/organisations/:orgId',
    adminRoute(objectSchema),
    async (request) => {
      const { orgId } = OrgParamsSchema.parse(request.params);
      return deleteOrganisation({ orgId, actor: requireAdminActor(request) });
    },
  );

  app.patch(
    '/internal/admin/organisations/:orgId/members/:userId',
    adminRoute(nullableObjectSchema),
    async (request) => {
      const { orgId, userId } = OrgMemberParamsSchema.parse(request.params);
      const body = OrgMemberRoleUpdateSchema.parse(request.body);
      return updateAdminOrganisationMemberRole({
        orgId,
        userId,
        role: body.role,
        actor: requireAdminLifecycleActor(request),
      });
    },
  );

  app.patch(
    '/internal/admin/organisations/:orgId/teams/:teamId',
    adminRoute(nullableObjectSchema),
    async (request) => {
      const { orgId, teamId } = TeamParamsSchema.parse(request.params);
      const body = TeamUpdateSchema.parse(request.body);
      return updateAdminTeam(orgId, teamId, {
        name: body.name,
        description: body.description,
        allowedEmailDomains: body.allowed_email_domains,
        allowedEmails: body.allowed_emails,
      });
    },
  );
}
