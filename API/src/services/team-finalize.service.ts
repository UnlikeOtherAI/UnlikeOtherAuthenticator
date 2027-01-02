import { assertEntryTeam } from './entry-team-interface.service.js';
import { assertLoginOrganization } from './login-organization.service.js';
import * as authEvidenceService from './authentication-evidence.service.js';
import type { VerifiedAuthenticationEvent } from './authentication-evidence.service.js';
import type { AuthenticationEvidence, PrismaClient } from '@prisma/client';
import { AppError } from '../utils/errors.js';

import { getAdminAuthDomain, getAuthServiceIdentifier, requireEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { normalizeDomain } from '../utils/domain.js';
import type { ClientConfig } from './config.service.js';
import { finalizeAuthenticatedUser } from './access-request-flow.service.js';
import { lockAndAssertAuthenticationEpoch } from './authentication-epoch.service.js';
import { lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import { resolveTwoFaPolicy } from './twofactor-policy.service.js';
import { signTwoFaChallenge } from './twofactor-challenge.service.js';
import { startTwoFactorSetup, type TwoFactorSetupResult } from './twofactor-setup.service.js';

type FinalizeWithPolicyDeps = {
  currentTwoFaEnabled?: boolean;
  policyLockHeld?: boolean;
  policyPrisma?: PrismaClient;
  prisma?: PrismaClient;
  twoFaPolicyPrisma?: PrismaClient;
  teamPrisma?: PrismaClient;
};

export type TeamFinalizeOutcome =
  | { kind: 'twofa'; twofa_token: string }
  | { kind: 'twofa_enroll_required'; setup: TwoFactorSetupResult }
  | {
      kind: 'granted';
      finalResult: Awaited<ReturnType<typeof finalizeAuthenticatedUser>>;
    };

/**
 * Shared post-identity-verification finalization: resolve the effective 2FA policy for a user and
 * either (a) return a 2FA challenge / forced-enroll setup, exactly mirroring the existing
 * login.ts / social-callback branching, or (b) finalize and issue the (optionally team-scoped)
 * authorization code. Centralizing this means /auth/login, /auth/verify-code, and
 * /auth/select-team can't drift on 2FA-vs-scope ordering (Phase 3b Task 6/7).
 */
export async function finalizeWithTwoFaPolicy(
  params: {
    userId: string;
    credentialEpoch: number;
    twoFaEnabled: boolean;
    config: ClientConfig;
    configUrl: string;
    redirectUrl: string;
    /** Opaque relying-party `state` carried from the authorize request on a
     *  signed continuation artifact, echoed on the final redirect. */
    state?: string;
    rememberMe: boolean;
    requestAccess: boolean;
    primaryJustVerified?: boolean;
    verifiedPrimaryEvent?: VerifiedAuthenticationEvent;
    managementIntentId?: string;
    machineIntentId?: string;
    authenticationEvidenceId?: string;
  authMethod: string;
    codeChallenge?: string;
    codeChallengeMethod?: 'S256';
    ip?: string | null;
    orgId?: string;
    teamId?: string;
  },
  deps?: FinalizeWithPolicyDeps,
): Promise<TeamFinalizeOutcome> {
  assertLoginOrganization(params.config, params.orgId);
  if (!deps?.policyLockHeld) {
    const transactionPrisma = deps?.prisma ?? getAdminPrisma();
    return runInTransaction(transactionPrisma, async (tx) => {
      // The global product-policy fence is always first. Organisation/domain
      // policy writers take its exclusive form, so the policy decision and
      // challenge/setup/code write form one serializable unit.
      await lockProductTeamPolicyShared(tx);
      const authenticationState = await lockAndAssertAuthenticationEpoch(
        {
          userId: params.userId,
          domain: params.config.domain,
          credentialEpoch: params.credentialEpoch,
        },
        { prisma: tx, fallbackTwoFaEnabled: params.twoFaEnabled },
      );
      return finalizeWithTwoFaPolicy(params, {
        ...deps,
        policyLockHeld: true,
        prisma: tx,
        policyPrisma: deps?.policyPrisma ?? tx,
        twoFaPolicyPrisma: deps?.twoFaPolicyPrisma ?? deps?.policyPrisma ?? tx,
        teamPrisma: deps?.teamPrisma ?? tx,
        currentTwoFaEnabled: authenticationState.twoFaEnabled,
      });
    });
  }

  let prevalidatedEvidence: AuthenticationEvidence | undefined;
  if (!params.authenticationEvidenceId && params.primaryJustVerified) {
    if (!params.verifiedPrimaryEvent) throw new Error('verified authentication event required');
    const evidenceInput = {
      userId: params.userId,
      credentialEpoch: params.credentialEpoch,
      method: params.authMethod,
      verifiedEvent: params.verifiedPrimaryEvent,
      config: params.config,
      configUrl: params.configUrl,
      redirectUrl: params.redirectUrl,
      codeChallenge: params.codeChallenge,
    };
    if (Object.prototype.hasOwnProperty.call(authEvidenceService, 'recordIndependentAuthenticationRow')) {
      const minted = await authEvidenceService.recordIndependentAuthenticationRow(evidenceInput, deps?.prisma);
      if (minted) {
        prevalidatedEvidence = minted;
        params = { ...params, authenticationEvidenceId: minted.id };
      }
    } else {
      const id = await authEvidenceService.recordIndependentAuthentication(evidenceInput, deps?.prisma);
      params = { ...params, authenticationEvidenceId: id };
    }
  }
  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
  const audience = getAuthServiceIdentifier();
  if (!params.managementIntentId && (params.orgId === undefined) !== (params.teamId === undefined)) {
    throw new Error('team scope requires both orgId and teamId');
  }
  const team =
    params.orgId === undefined ? {} : { orgId: params.orgId, teamId: params.teamId as string };

  await assertEntryTeam(params.config, params, deps?.teamPrisma ?? deps?.prisma ?? getAdminPrisma());

  // When team selection is transactional, use that transaction so a
  // freshly accepted invite's organisation policy is visible before commit.
  const twoFaPolicy = await resolveTwoFaPolicy(
    {
      config: params.config,
      userId: params.userId,
      orgId:
        params.orgId ??
        (params.requestAccess ? params.config.access_requests?.target_org_id : undefined),
    },
    deps?.twoFaPolicyPrisma || deps?.policyPrisma || deps?.prisma
      ? { prisma: deps.twoFaPolicyPrisma ?? deps.policyPrisma ?? deps.prisma }
      : undefined,
  );

  const twoFaEnabled = deps?.currentTwoFaEnabled ?? params.twoFaEnabled;
  const evidence = params.authMethod === 'sso' && params.authenticationEvidenceId ? await authEvidenceService.requireAuthenticationEvidence({
    id: params.authenticationEvidenceId, userId: params.userId, credentialEpoch: params.credentialEpoch,
    clientDomain: params.config.domain }, deps?.prisma ?? getAdminPrisma()) : null;
  const personalFactorCompleted = normalizeDomain(params.config.domain) !== normalizeDomain(getAdminAuthDomain()) &&
    evidence?.provenance === 'sso' && Boolean(evidence.mfaCompletedAt &&
    evidence.mfaCompletedAt.getTime() + 600000 > Date.now());
  if ((twoFaPolicy !== 'OFF' || params.managementIntentId || params.machineIntentId) && twoFaEnabled && !personalFactorCompleted) {
    const twofa_token = await signTwoFaChallenge({
      userId: params.userId,
      credentialEpoch: params.credentialEpoch,
      domain: params.config.domain,
      configUrl: params.configUrl,
      redirectUrl: params.redirectUrl,
      state: params.state,
      authMethod: params.authMethod,
      authenticationEvidenceId: params.authenticationEvidenceId,
      managementIntentId: params.managementIntentId,
      machineIntentId: params.machineIntentId,
      rememberMe: params.rememberMe,
      requestAccess: params.requestAccess,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      ...team,
      sharedSecret: SHARED_SECRET,
      audience,
    });
    return { kind: 'twofa', twofa_token };
  }

  if (twoFaPolicy === 'REQUIRED' && !personalFactorCompleted) {
    if (evidence?.provenance === 'sso') {
      throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED');
    }
    const setup = await startTwoFactorSetup(
      {
        userId: params.userId,
        credentialEpoch: params.credentialEpoch,
        config: params.config,
        configUrl: params.configUrl,
        finalize: {
          authMethod: params.authMethod,
      authenticationEvidenceId: params.authenticationEvidenceId,
      managementIntentId: params.managementIntentId,
      machineIntentId: params.machineIntentId,
          redirectUrl: params.redirectUrl,
          state: params.state,
          rememberMe: params.rememberMe,
          requestAccess: params.requestAccess,
          codeChallenge: params.codeChallenge,
          codeChallengeMethod: params.codeChallengeMethod,
          ...team,
        },
      },
      deps?.prisma ? { prisma: deps.prisma } : undefined,
    );
    return { kind: 'twofa_enroll_required', setup };
  }

  const finalResult = await finalizeAuthenticatedUser(
    {
      userId: params.userId,
      credentialEpoch: params.credentialEpoch,
      config: params.config,
      configUrl: params.configUrl,
      redirectUrl: params.redirectUrl,
      state: params.state,
      rememberMe: params.rememberMe,
      requestAccess: params.requestAccess,
      authMethod: params.authMethod,
      authenticationEvidenceId: params.authenticationEvidenceId,
      managementIntentId: params.managementIntentId,
      machineIntentId: params.machineIntentId,
      twoFaCompleted: personalFactorCompleted,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      ip: params.ip,
      ...team,
    },
    deps?.prisma
      ? {
          authenticationEpochLocked: true,
          epochAlreadyVerified: true,
          ...(prevalidatedEvidence ? { prevalidatedEvidence } : {}),
          prisma: deps.prisma,
          ...(deps.policyPrisma ? { policyPrisma: deps.policyPrisma } : {}),
          // Keep code/signature-continuation issuance in the caller's team
          // selection transaction. A replay collision can then roll back every
          // grant or invite mutation produced by the losing request.
          signatureDeps: {
            prisma: deps.prisma,
            teamPrisma: deps.teamPrisma ?? deps.prisma,
          },
          teamPrisma: deps.teamPrisma,
        }
      : undefined,
  );

  return { kind: 'granted', finalResult };
}
