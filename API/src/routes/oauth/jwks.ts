import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import { isOAuthAccessTokenJwksEnabled, isUserAccessTokenRs256Enabled } from '../../config/env.js';
import { buildPublicErrorBody } from '../../utils/error-response.js';

type AccessTokenJwksMod = typeof import('../../services/oauth/access-token.service.js');
type UserAccessTokenJwksMod = typeof import('../../services/user-access-token-key.service.js');

let cachedAccessTokenMod: AccessTokenJwksMod | undefined;
let cachedUserAccessTokenMod: UserAccessTokenJwksMod | undefined;

export function registerOAuthJwksRoute(app: FastifyInstance): void {
  let cachedCacheKey = '';
  let cachedBuffer: Buffer | undefined;
  let cachedEtag = '';
  app.get('/oauth/jwks.json', async (request, reply) => {
    const resourceTokens = isOAuthAccessTokenJwksEnabled();
    const userAccessTokens = isUserAccessTokenRs256Enabled();
    if (!resourceTokens && !userAccessTokens) {
      reply.status(404).send(buildPublicErrorBody({ statusCode: 404 }));
      return;
    }
    const sets = await Promise.all([
      resourceTokens
        ? (cachedAccessTokenMod
            ? Promise.resolve(cachedAccessTokenMod)
            : import('../../services/oauth/access-token.service.js').then((m) => (cachedAccessTokenMod = m))
          ).then((m) => m.getAccessTokenPublicJwks())
        : Promise.resolve({ keys: [] }),
      userAccessTokens
        ? (cachedUserAccessTokenMod
            ? Promise.resolve(cachedUserAccessTokenMod)
            : import('../../services/user-access-token-key.service.js').then((m) => (cachedUserAccessTokenMod = m))
          ).then((m) => m.getUserAccessTokenPublicJwks())
        : Promise.resolve({ keys: [] }),
    ]);
    const keys = sets.flatMap((set) => set.keys);
    const keySignature = keys.map((k) => `${k.kid ?? ''}:${k.n ?? ''}`).join('|');
    if (keySignature !== cachedCacheKey || !cachedBuffer) {
      cachedCacheKey = keySignature;
      cachedBuffer = Buffer.from(JSON.stringify({ keys }), 'utf-8');
      cachedEtag = `"${createHash('sha256').update(cachedBuffer).digest('base64url').slice(0, 22)}"`;
    }
    reply.header('Cache-Control', 'public, max-age=300');
    reply.header('ETag', cachedEtag);
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(cachedEtag)) {
      reply.status(304).send();
      return;
    }
    reply.type('application/json; charset=utf-8').send(cachedBuffer);
  });
}
