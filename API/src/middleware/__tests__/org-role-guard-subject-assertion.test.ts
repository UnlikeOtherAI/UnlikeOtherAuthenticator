import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { requireOrgRole, resolveOrgUserClaims } from '../org-role-guard.js';

const verifySubjectAssertion = vi.fn();
const lockEpochShared = vi.fn();
const isEpochMismatch = vi.fn();
const getActiveOrg = vi.fn();

vi.mock('../../services/confidential-token-exchange.service.js', () => ({
  verifyConfidentialSubjectToken: (...args: unknown[]) => verifySubjectAssertion(...args),
}));

vi.mock('../../services/authentication-epoch.service.js', () => ({
  lockAndAssertAuthenticationEpochShared: (...args: unknown[]) => lockEpochShared(...args),
  isAuthenticationEpochMismatchError: (...args: unknown[]) => isEpochMismatch(...args),
}));

vi.mock('../../services/org-context.service.js', () => ({
  getActiveClientOrgContext: (...args: unknown[]) => getActiveOrg(...args),
}));

const request = (overrides: { accessToken?: string; assertion?: string; teamId?: string } = {}) => {
  const headers: Record<string, string> = {};
  if (overrides.accessToken !== undefined) headers['x-uoa-access-token'] = overrides.accessToken;
  if (overrides.assertion !== undefined) headers['x-uoa-subject-assertion'] = overrides.assertion;
  return {
    method: 'GET', routeOptions: { url: '/org/organisations/:orgId/teams/:teamId' },
    headers,
    query: { domain: 'api.nessie.works' },
    configJwt: 'verified-nessie-config.jwt',
    config: {
      domain: 'api.nessie.works',
      org_features: { enabled: true, groups_enabled: true, backend_org_management: true },
    },
    params: { orgId: 'org_1', teamId: overrides.teamId ?? 'team_1' },
    adminDb: { user: { findUnique: vi.fn().mockResolvedValue({ email: 'user@example.com' }) } },
  } as unknown as FastifyRequest;
};

afterEach(() => {
  verifySubjectAssertion.mockReset();
  lockEpochShared.mockReset();
  isEpochMismatch.mockReset();
  getActiveOrg.mockReset();
});

describe('requireOrgRole — subject assertion user mode', () => {
  it('resolves a subject assertion for a user-scoped route without selecting backend mode', async () => {
    verifySubjectAssertion.mockResolvedValueOnce({
      sub: 'user_1', tv: 7, active: { orgId: 'org_1', teamId: 'team_1' },
    });
    lockEpochShared.mockResolvedValueOnce({ tokenVersion: 7 });
    getActiveOrg.mockResolvedValueOnce({
      org_id: 'org_1', tenant_slug: 'live-team', org_role: 'admin',
      teams: ['team_1'], team_roles: { team_1: 'admin' },
    });

    await expect(resolveOrgUserClaims(request({ assertion: 'nessie.subject.assertion' })))
      .resolves.toMatchObject({
        userId: 'user_1',
        org: { org_id: 'org_1', org_role: 'admin' },
        active: { orgId: 'org_1', teamId: 'team_1' },
      });
  });

  it('re-resolves a Nessie assertion into normal claims before applying the required role', async () => {
    verifySubjectAssertion.mockResolvedValueOnce({
      sub: 'user_1', tv: 7, active: { orgId: 'org_1', teamId: 'team_1' },
    });
    lockEpochShared.mockResolvedValueOnce({ tokenVersion: 7 });
    getActiveOrg.mockResolvedValueOnce({
      org_id: 'org_1', tenant_slug: 'live-team', org_role: 'owner',
      teams: ['team_1'], team_roles: { team_1: 'admin' },
    });
    const input = request({ assertion: 'nessie.subject.assertion' });

    await requireOrgRole('owner')(input, {} as FastifyReply);

    expect(verifySubjectAssertion).toHaveBeenCalledWith({
      allowAgentGrant: true,
      subjectToken: 'nessie.subject.assertion',
      configJwt: 'verified-nessie-config.jwt',
      sourceDomain: 'api.nessie.works',
      audience: 'https://authentication.unlikeotherai.com/org',
      twoFaEnabled: false,
    });
    expect(lockEpochShared).toHaveBeenCalledWith(
      { userId: 'user_1', domain: 'api.nessie.works', credentialEpoch: 7 },
      expect.objectContaining({ prisma: (input as unknown as { adminDb: unknown }).adminDb }),
    );
    expect(getActiveOrg).toHaveBeenCalledWith(
      { userId: 'user_1', domain: 'api.nessie.works', orgId: 'org_1', groupsEnabled: true },
      expect.objectContaining({ prisma: (input as unknown as { adminDb: unknown }).adminDb }),
    );
    expect(input.accessTokenClaims).toMatchObject({
      userId: 'user_1', tokenVersion: 7, email: 'user@example.com',
      org: { org_id: 'org_1', org_role: 'owner' },
      active: { orgId: 'org_1', teamId: 'team_1', tenantSlug: 'live-team' },
    });
  });

  it('binds a program roster read to the team in its grant assertion', async () => {
    verifySubjectAssertion.mockResolvedValueOnce({
      sub: 'user_1', tv: 7, active: { orgId: 'org_1', teamId: 'team_1' },
      verifiedAgentGrant: { evidence: {} },
    });
    await expect(requireOrgRole()(request({ assertion: 'program.assertion', teamId: 'team_2' }), {} as FastifyReply))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(getActiveOrg).not.toHaveBeenCalled();
  });

  it('requires a human sign-in assertion on an organisation update', async () => {
    const update = Object.assign(request({ assertion: 'program.assertion' }), {
      method: 'PUT', routeOptions: { url: '/org/organisations/:orgId' },
    });
    verifySubjectAssertion.mockRejectedValueOnce(new Error('INVALID_SUBJECT_TOKEN'));
    await expect(requireOrgRole('owner')(update, {} as FastifyReply)).rejects.toThrow();
    expect(verifySubjectAssertion).toHaveBeenCalledWith(expect.objectContaining({ allowAgentGrant: false }));
    expect(getActiveOrg).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/org/kyc/status', true],
    ['GET', '/org/organisations/:orgId/contracts/:contractKey', true],
    ['POST', '/org/kyc/sessions', false],
    ['POST', '/org/kyc/refresh', false],
    ['POST', '/org/organisations/:orgId/contracts/:contractKey/sign', false],
    ['POST', '/org/organisations/:orgId/contracts/:contractKey/ask', false],
  ])('lets a connected program read its person’s standing but not change it: %s %s', async (method, url, allowAgentGrant) => {
    const input = Object.assign(request({ assertion: 'program.assertion' }), { method, routeOptions: { url } });
    verifySubjectAssertion.mockRejectedValueOnce(new Error('INVALID_SUBJECT_TOKEN'));
    await expect(resolveOrgUserClaims(input)).rejects.toThrow();
    expect(verifySubjectAssertion).toHaveBeenCalledWith(expect.objectContaining({ allowAgentGrant }));
  });

  it('keeps a different active team as provenance and lets the target service authorize it', async () => {
    verifySubjectAssertion.mockResolvedValueOnce({
      sub: 'user_1', tv: 7, active: { orgId: 'org_1', teamId: 'team_other' },
    });
    lockEpochShared.mockResolvedValueOnce({ tokenVersion: 7 });
    getActiveOrg.mockResolvedValueOnce({
      org_id: 'org_1', tenant_slug: 'live-team', org_role: 'member',
      teams: ['team_other'], team_roles: { team_other: 'admin' },
    });
    const input = request({ assertion: 'assertion', teamId: 'team_target' });

    await requireOrgRole()(input, {} as FastifyReply);

    expect(lockEpochShared).toHaveBeenCalledOnce();
    expect(getActiveOrg).toHaveBeenCalledOnce();
    expect(input.accessTokenClaims).toMatchObject({
      active: { orgId: 'org_1', teamId: 'team_other' },
    });
  });

  it('refuses a stale credential epoch', async () => {
    verifySubjectAssertion.mockResolvedValueOnce({
      sub: 'user_1', tv: 7, active: { orgId: 'org_1', teamId: 'team_1' },
    });
    lockEpochShared.mockRejectedValueOnce(new Error('credential epoch changed'));
    isEpochMismatch.mockReturnValueOnce(true);
    await expect(requireOrgRole()(request({ assertion: 'assertion' }), {} as FastifyReply))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401, message: 'INVALID_SUBJECT_TOKEN' });
  });

  it.each([
    { accessToken: 'user.access.token', assertion: 'nessie.subject.assertion' },
    { assertion: 'first.assertion, second.assertion' },
  ])('refuses ambiguous or repeated user credentials', async (headers) => {
    await expect(requireOrgRole()(request(headers), {} as FastifyReply))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401, message: 'INVALID_SUBJECT_TOKEN' });
    expect(verifySubjectAssertion).not.toHaveBeenCalled();
  });
});
