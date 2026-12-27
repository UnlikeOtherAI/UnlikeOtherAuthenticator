import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getAdminPrisma } from '../db/prisma.js';
import { createRateLimiter, normalizeRateLimitIp } from '../middleware/rate-limiter.js';
import { authenticateScim, listScimResources, mutateScimResource, scimResource,
  SCIM_ERROR } from '../services/enterprise-scim.service.js';
import { AppError } from '../utils/errors.js';
import { projectScimResource } from '../services/enterprise-scim-protocol.service.js';

const ScimConnectionParamSchema = z.object({ connectionId: z.string().min(1).max(100) }).passthrough();
const ScimConnectionExactSchema = z.object({ connectionId: z.string() });
const ScimResourceIdParamSchema = z.object({ connectionId: z.string(), id: z.string() });
const ScimListQuerySchema = z.object({
  filter: z.string().max(1000).optional(),
  startIndex: z.coerce.number().int().min(1).default(1),
  count: z.coerce.number().int().min(0).max(200).default(100),
  attributes: z.string().max(1000).optional(),
  excludedAttributes: z.string().max(1000).optional(),
}).strict();
const ScimProjectionQuerySchema = z.object({
  attributes: z.string().max(1000).optional(),
  excludedAttributes: z.string().max(1000).optional(),
}).strict();

export function registerScimRoutes(app: FastifyInstance): void {
  // Encapsulate SCIM routes in a child plugin so the 500 KB `application/scim+json`
  // body parser and SCIM response hooks only apply to `/scim/v2/*` endpoints.
  app.register(async (scim) => {
    if (!scim.hasContentTypeParser('application/scim+json')) {
      scim.addContentTypeParser(
        'application/scim+json',
        { parseAs: 'string', bodyLimit: 500000 },
        scim.getDefaultJsonParser('error', 'error'),
      );
    }
    const errors = new WeakMap<object, string>();
    // Keep both hooks synchronous callbacks (never `async`): an `async` `onSend` or `onError`
    // defers Fastify 5's `onSendEnd` across microtasks, racing with `wrapThenable`.
    scim.addHook('onError', (request, _reply, error, done) => {
      if (request.url.startsWith('/scim/v2/c/')) {
        const types: Record<string, string> = { SCIM_INVALID_FILTER: 'invalidFilter', SCIM_INVALID_PATH: 'invalidPath',
          SCIM_UNIQUENESS: 'uniqueness', SCIM_RECONCILIATION_REQUIRED: 'mutability', SCIM_INVALID_SYNTAX: 'invalidSyntax',
          SCIM_INVALID_MEMBER: 'invalidValue', SCIM_USER_NAME_REQUIRED: 'invalidValue', SCIM_GROUP_NAME_REQUIRED: 'invalidValue' };
        if (Object.hasOwn(types, error.message)) errors.set(request, types[error.message]);
      }
      done();
    });
    const base = '/scim/v2/c/:connectionId';
    const rate = createRateLimiter({ keyBuilder: (request) => `scim:${normalizeRateLimitIp(request.ip)}`, limit: 120, windowMs: 60000 });
    const authorize = async (request: Parameters<typeof rate>[0]) => {
      const { connectionId } = ScimConnectionParamSchema.parse(request.params);
      await authenticateScim(connectionId, typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined);
    };
    const preHandler = [rate, authorize];
    scim.addHook('onSend', (request, reply, payload, done) => {
      if (!request.url.startsWith('/scim/v2/c/')) {
        done(null, payload);
        return;
      }
      reply.header('Cache-Control', 'no-store').type('application/scim+json');
      if (reply.statusCode >= 400) {
        done(null, JSON.stringify({ schemas: [SCIM_ERROR], status: String(reply.statusCode),
          ...(errors.has(request) ? { scimType: errors.get(request) } : {}),
          detail: 'The provisioning request could not be completed.' }));
        return;
      }
      done(null, payload);
    });
    scim.get(`${base}/ServiceProviderConfig`, { preHandler }, async () => ({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'], patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 }, changePassword: { supported: false },
      sort: { supported: false }, etag: { supported: true },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Connection bearer',
        description: 'Dedicated connection-scoped provisioning bearer', primary: true }],
    }));
    scim.get(`${base}/ResourceTypes`, { preHandler }, async () => ({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2,
      Resources: ['User', 'Group'].map((type) => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
        id: type, name: type, endpoint: `/${type}s`, schema: `urn:ietf:params:scim:schemas:core:2.0:${type}` })),
    }));
    scim.get(`${base}/Schemas`, { preHandler }, async () => ({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2,
      Resources: ['User', 'Group'].map((type) => ({ id: `urn:ietf:params:scim:schemas:core:2.0:${type}`, name: type,
        attributes: (type === 'User' ? ['userName', 'displayName', 'active', 'emails', 'name'] : ['displayName', 'members'])
          .map((name) => ({ name, type: name === 'active' ? 'boolean' : ['members', 'emails', 'name'].includes(name) ? 'complex' : 'string',
            multiValued: ['members', 'emails'].includes(name), required: name === (type === 'User' ? 'userName' : 'displayName'),
            mutability: 'readWrite', returned: 'default', uniqueness: 'none' })) })),
    }));
    for (const resourceType of ['Users', 'Groups']) {
      const path = `${base}/${resourceType}`;
      scim.get(path, { preHandler }, async (request) => {
        const { connectionId } = ScimConnectionExactSchema.parse(request.params);
        const query = ScimListQuerySchema.parse(request.query);
        const result = await listScimResources(connectionId, resourceType, query);
        return { ...result, Resources: result.Resources.map((resource) => projectScimResource(resource, query)) };
      });
      scim.get(`${path}/:id`, { preHandler }, async (request, reply) => {
        const { connectionId, id } = ScimResourceIdParamSchema.parse(request.params);
        const row = await getAdminPrisma().scimResourceLink.findFirst({ where: { id, connectionId, resourceType, deletedAt: null } });
        if (!row) throw new AppError('NOT_FOUND', 404);
        const projection = ScimProjectionQuerySchema.parse(request.query);
        return reply.header('ETag', `W/"${row.version}"`).send(projectScimResource(scimResource(row), projection));
      });
      scim.post(path, { preHandler }, async (request, reply) => {
        const { connectionId } = ScimConnectionExactSchema.parse(request.params);
        const resource = await mutateScimResource(connectionId, resourceType, request.body, { bearer: request.headers.authorization });
        return reply.code(201).header('Location', resource?.meta.location ?? '').header('ETag', resource?.meta.version ?? '').send(resource);
      });
      for (const method of ['PUT', 'PATCH', 'DELETE'] as const) scim.route({ method, url: `${path}/:id`, preHandler,
        handler: async (request, reply) => {
          const { connectionId, id } = ScimResourceIdParamSchema.parse(request.params);
          const ifMatch = typeof request.headers['if-match'] === 'string' ? request.headers['if-match'] : undefined;
          const resource = await mutateScimResource(connectionId, resourceType, request.body,
            { id, ifMatch, patch: method === 'PATCH', remove: method === 'DELETE', bearer: request.headers.authorization });
          return method === 'DELETE' ? reply.code(204).send() : reply.header('ETag', resource?.meta.version ?? '').send(resource);
        } });
    }
    // Preserve RFC 7644 SCIM error JSON envelope for unknown paths under `/scim/v2/c/*`.
    scim.all(base, { preHandler }, async () => {
      throw new AppError('NOT_FOUND', 404);
    });
    scim.all(`${base}/*`, { preHandler }, async () => {
      throw new AppError('NOT_FOUND', 404);
    });
  });
}
