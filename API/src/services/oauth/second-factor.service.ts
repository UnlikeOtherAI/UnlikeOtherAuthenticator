import { authorizeCredentialSurface } from '../credential-route-registry.service.js';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { getAuthServiceIdentifier, requireEnv } from '../../config/env.js';
import { checkCredential } from '../../routes/auth/credential-attempts.js';
import { AppError } from '../../utils/errors.js';
import { decryptTwoFaSecret } from '../../utils/twofa-secret.js';
import type { ClientConfig } from '../config.service.js';
import { resolveTwoFaPolicy } from '../twofactor-policy.service.js';
import { verifyTwoFactorForLogin } from '../twofactor-login.service.js';
import { startTwoFactorSetup } from '../twofactor-setup.service.js';
import { verifyTwoFaSetupToken } from '../twofactor-setup-token.service.js';
import { enrollTwoFactorForUser } from '../twofactor-enroll.service.js';

/** Password is reverified under the credential lock on every step. Setup is bound
 * to the entire validated authorization request, so it cannot be retargeted. */
export async function completePublicSecondFactor(input: {
  userId: string; credentialEpoch: number; twoFaEnabled: boolean; authenticationEvidenceId?: string; authMethod?: string;
  config: ClientConfig; context: Record<string, unknown>; code?: string; setupToken?: string; request?: FastifyRequest;
}, prisma: PrismaClient) {
  await authorizeCredentialSurface('public_authorization', { userId: input.userId, clientDomain: input.config.domain,
    credentialEpoch: input.credentialEpoch, authenticationEvidenceId: input.authenticationEvidenceId, method: input.authMethod }, prisma);
  const policy = await resolveTwoFaPolicy({ config: input.config, userId: input.userId }, { prisma });
  if (policy === 'OFF') return { completed: false };
  if (input.twoFaEnabled) {
    const code = input.code;
    if (!code) return { response: { ok: true, twofa_required: true } };
    const verify = () => verifyTwoFactorForLogin({ userId: input.userId, code }, { prisma });
    if (input.request) await checkCredential(input.request, 'verify', input.userId, verify);
    else await verify();
    return { completed: true };
  }
  if (policy !== 'REQUIRED') return { completed: false };
  const configUrl = 'urn:uoa:public-setup:' + createHash('sha256')
    .update(JSON.stringify(Object.entries(input.context).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex');
  const enrollCode = input.code;
  if (!input.setupToken || !enrollCode) {
    const setup = await startTwoFactorSetup({ ...input, configUrl, finalize: {
      authMethod: input.authMethod ?? 'email_password', authenticationEvidenceId: input.authenticationEvidenceId, rememberMe: false, requestAccess: false,
      redirectUrl: String(input.context.redirect_uri ?? ''), codeChallenge: String(input.context.code_challenge ?? ''),
      codeChallengeMethod: 'S256' } }, { prisma });
    return { response: { ok: true, twofa_enroll_required: true, ...setup } };
  }
  const sharedSecret = requireEnv('SHARED_SECRET').SHARED_SECRET;
  const setup = await verifyTwoFaSetupToken({ prisma: prisma,
    token: input.setupToken, sharedSecret, audience: getAuthServiceIdentifier(),
  });
  if (setup.userId !== input.userId || setup.credentialEpoch !== input.credentialEpoch ||
      setup.domain !== input.config.domain || setup.configUrl !== configUrl) {
    throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
  }
  const totpSecret = decryptTwoFaSecret({ encryptedSecret: setup.encryptedSecret, sharedSecret });
  const enroll = () => enrollTwoFactorForUser({ userId: input.userId, totpSecret, code: enrollCode }, { prisma });
  if (input.request) await checkCredential(input.request, 'enroll', input.userId, enroll);
  else await enroll();
  return { completed: true };
}
