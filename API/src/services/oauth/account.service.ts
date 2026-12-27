import { credentialArtifactSource } from '../credential-artifact.service.js';
import { authorizeCredentialSurface } from '../credential-route-registry.service.js';
import { publicCredentialSource } from './credential-source.service.js';
import { jwtVerify } from 'jose';
import type { Prisma, PrismaClient } from '@prisma/client';
import { getPublicBaseUrl } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { assertNotBannedAtLogin } from '../ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from '../login-domain-policy.service.js';
import { getAccessTokenLocalJwks } from './access-token.service.js';
import { getOAuthClient } from './client.service.js';
import { buildMcpClientConfig } from './config.service.js';
import { validatePublicScopes } from './scopes.service.js';
import { lockAndAssertAuthenticationEpoch } from '../authentication-epoch.service.js';
import { lockProductTeamPolicyShared } from '../product-team-policy-lock.service.js';
import { resolveTwoFaPolicy, isTwoFaAuthenticationSufficient } from '../twofactor-policy.service.js';
import { isActiveUser } from '../entity-lifecycle.service.js';

export async function verifyPublicAccountToken(authorization: string | undefined, scope: string) {
  try {
    if (!authorization?.startsWith('Bearer ')) throw new Error('missing');
    const { payload } = await jwtVerify(authorization.slice(7), await getAccessTokenLocalJwks(), {
      algorithms: ['RS256'], typ: 'at+jwt', issuer: getPublicBaseUrl(), audience: getPublicBaseUrl(),
      requiredClaims: ['sub', 'exp', 'iat', 'tv', 'client_id', 'domain', 'token_use'],
    });
    if (payload.token_use !== 'public_oauth' || typeof payload.sub !== 'string' ||
        typeof payload.client_id !== 'string' || typeof payload.domain !== 'string' ||
        typeof payload.tv !== 'number' || !Number.isSafeInteger(payload.tv) || payload.tv < 0 ||
        typeof payload.exp !== 'number' || typeof payload.scope !== 'string') throw new Error('claims');
    const client = await getOAuthClient(payload.client_id);
    if (!client) throw new Error('client');
    const config = buildMcpClientConfig(client.redirectUris, client.nativeApp);
    if (payload.domain !== config.domain) throw new Error('domain');
    validatePublicScopes(payload.scope, client.scopes);
    if (!payload.scope.split(' ').includes(scope)) throw new AppError('FORBIDDEN', 403, 'INSUFFICIENT_SCOPE');
    return { ...publicCredentialSource(payload), artifact: credentialArtifactSource(payload, 'public'), userId: payload.sub, domain: config.domain, credentialEpoch: payload.tv,
      expiresAt: payload.exp, twoFaCompleted: payload.twofa === true, config, clientId: payload.client_id };
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) throw error;
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
}

export async function authorizePublicAccount(
  account: Awaited<ReturnType<typeof verifyPublicAccountToken>>, prisma: Prisma.TransactionClient,
  surface: 'public_access' | 'kelpie_connect' | 'kelpie_pair' = 'public_access',
) {
  await lockProductTeamPolicyShared(prisma);
  const client = await getOAuthClient(account.clientId, prisma);
  if (!client) throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  await lockAndAssertAuthenticationEpoch(account, { prisma });
  if (account.expiresAt <= Date.now() / 1000) throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  await authorizeCredentialSurface(surface, { userId: account.userId, clientDomain: account.domain, nativeApp: client.nativeApp?.identifier,
    credentialEpoch: account.credentialEpoch, assuranceId: account.assuranceId,
    authenticationEvidenceId: account.authenticationEvidenceId, allowConsumedEvidence: true, artifact: account.artifact }, prisma);
  const [user, policy] = await Promise.all([
    prisma.user.findUnique({ where: { id: account.userId }, select: { lifecycleStatus: true, accountExpiresAt: true, twoFaEnabled: true } }),
    resolveTwoFaPolicy({ config: account.config, userId: account.userId }, { prisma }),
  ]);
  if (!user || !isActiveUser(user) || !isTwoFaAuthenticationSufficient({ policy, twoFaEnabled: user.twoFaEnabled, twoFaCompleted: account.twoFaCompleted })) {
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
  try {
    const db = prisma as unknown as PrismaClient;
    await Promise.all([
      assertEmailDomainAllowedForLogin({ userId: account.userId, domain: account.domain }, { prisma: db }),
      assertNotBannedAtLogin({ userId: account.userId, domain: account.domain, ip: null }, { prisma: db }),
    ]);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) {
      throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
    }
    throw error;
  }
  return client;
}
