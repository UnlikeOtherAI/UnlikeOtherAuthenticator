import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { readTeamInferenceAccess } from '../../services/team-nessie-inference.service.js';
import { requireDomainHashAuthForDomainQuery } from '../../middleware/domain-hash-auth.js';
import {
  checkOrgSlugAvailability,
  checkTeamSlugAvailability,
  resolveOrgById,
  resolveOrgHostname,
  resolveTeamById,
  resolveTeamHostname,
} from '../../services/team-hostname.service.js';

/**
 * `/domain/teams/resolve` and `/domain/slug-available` — the two reads a
 * product needs to serve tenant hostnames.
 *
 * Domain-hash bearer only, and that is the whole reason these are not `/org/*`
 * routes: resolving a hostname happens *before* anyone has an active team, so
 * there is no session to assert a subject from. A product asks "which tenant is
 * this host?" while rendering a cold page, then runs its own team-switch grant
 * with the ids it gets back. The server-owned product policy selects the
 * namespace: legacy domain isolation or the recognized cross-product directory.
 * Ambiguous organisation labels have no address in that namespace.
 */

const ResolveQuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    // Product clients append this to every /domain/* URL; accepted and unused.
    config_url: z.string().trim().min(1).max(2048).optional(),
    org: z.string().trim().min(1).max(63),
    team: z.string().trim().min(1).max(63),
  })
  .strict();

const ResolveOrgQuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1).max(2048).optional(),
    org: z.string().trim().min(1).max(63),
  })
  .strict();

const ByIdQuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();

const IdParamsSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

const AvailabilityQuerySchema = z
  .object({
    domain: z.string().trim().min(1),
    config_url: z.string().trim().min(1).max(2048).optional(),
    slug: z.string().trim().min(1).max(63),
    scope: z.enum(['organisation', 'team']),
    // Required for scope=team: availability is per organisation, never global.
    org_id: z.string().trim().min(1).optional(),
    // Product hostnames the caller wants treated as reserved on top of the
    // base list, so a product's own `api`/`app` labels cannot be claimed.
    reserved: z.string().trim().max(2048).optional(),
  })
  .strict();

const parseReserved = (value?: string): string[] | undefined =>
  value
    ?.split(',')
    .map((label) => label.trim().toLowerCase())
    .filter(Boolean);

export function registerDomainTeamHostnameRoutes(app: FastifyInstance): void {
  app.get('/domain/teams/:id/nessie-inference',
    { preHandler: [requireDomainHashAuthForDomainQuery] }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id } = IdParamsSchema.parse(request.params);
      const { domain, org_id } = ByIdQuerySchema.extend({ org_id: z.string().min(1).max(64) }).parse(request.query);
      return readTeamInferenceAccess({ teamId: id, orgId: org_id, domain });
    });

  app.get(
    '/domain/teams/resolve',
    { preHandler: [requireDomainHashAuthForDomainQuery] },
    async (request, reply) => {
      const { domain, org, team } = ResolveQuerySchema.parse(request.query);

      const resolved = await resolveTeamHostname({ domain, orgSlug: org, teamSlug: team });
      if (!resolved) {
        // The generic 404 every /domain/* miss answers: an unknown organisation
        // and a known organisation with an unknown team are the same reply, so
        // the shape of a tenant's team list is not readable from outside it.
        reply.status(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }

      reply.status(200).send({
        ok: true,
        org_id: resolved.orgId,
        org_name: resolved.orgName,
        org_slug: resolved.orgSlug,
        team_id: resolved.teamId,
        team_name: resolved.teamName,
        team_slug: resolved.teamSlug,
      });
    },
  );

  app.get(
    '/domain/organisations/resolve',
    { preHandler: [requireDomainHashAuthForDomainQuery] },
    async (request, reply) => {
      const { domain, org } = ResolveOrgQuerySchema.parse(request.query);

      const resolved = await resolveOrgHostname({ domain, orgSlug: org });
      if (!resolved) {
        reply.status(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }

      // Deliberately the organisation alone. Its teams are not listed here: a
      // guessable hostname must not become a directory of a customer's internal
      // structure. A product shows the teams a person belongs to only once that
      // person is authenticated, from their own membership.
      reply.status(200).send({
        ok: true,
        org_id: resolved.orgId,
        org_name: resolved.orgName,
        org_slug: resolved.orgSlug,
        org_icon_url: resolved.orgIconUrl,
      });
    },
  );

  app.get(
    '/domain/organisations/:id/address',
    { preHandler: [requireDomainHashAuthForDomainQuery] },
    async (request, reply) => {
      const { domain } = ByIdQuerySchema.parse(request.query);
      const { id } = IdParamsSchema.parse(request.params);

      const resolved = await resolveOrgById({ domain, orgId: id });
      if (!resolved) {
        reply.status(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }

      reply.status(200).send({
        ok: true,
        org_id: resolved.orgId,
        org_name: resolved.orgName,
        org_slug: resolved.orgSlug,
        org_icon_url: resolved.orgIconUrl,
      });
    },
  );

  app.get(
    '/domain/teams/:id/address',
    { preHandler: [requireDomainHashAuthForDomainQuery] },
    async (request, reply) => {
      const { domain } = ByIdQuerySchema.parse(request.query);
      const { id } = IdParamsSchema.parse(request.params);

      const resolved = await resolveTeamById({ domain, teamId: id });
      if (!resolved) {
        reply.status(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }

      // Both labels, in one read: a team's address needs the team slug AND its
      // organisation's, and a picker that moves the address bar would otherwise
      // make a request per row.
      reply.status(200).send({
        ok: true,
        team_id: resolved.teamId,
        team_name: resolved.teamName,
        team_slug: resolved.teamSlug,
        org_id: resolved.orgId,
        org_name: resolved.orgName,
        org_slug: resolved.orgSlug,
      });
    },
  );

  app.get(
    '/domain/slug-available',
    { preHandler: [requireDomainHashAuthForDomainQuery] },
    async (request, reply) => {
      const query = AvailabilityQuerySchema.parse(request.query);
      const reserved = parseReserved(query.reserved);

      if (query.scope === 'team') {
        if (!query.org_id) {
          reply.status(400).send({ ok: false, error: 'ORG_ID_REQUIRED' });
          return;
        }
        const org = await resolveOrgById({ domain: query.domain, orgId: query.org_id });
        if (!org) {
          reply.status(404).send({ ok: false, error: 'NOT_FOUND' });
          return;
        }

        const result = await checkTeamSlugAvailability({
          orgId: org.orgId,
          slug: query.slug,
          reservedLabels: reserved,
        });
        reply.status(200).send({ ok: true, ...result });
        return;
      }

      const result = await checkOrgSlugAvailability({
        domain: query.domain,
        slug: query.slug,
        reservedLabels: reserved,
      });
      reply.status(200).send({ ok: true, ...result });
    },
  );
}
