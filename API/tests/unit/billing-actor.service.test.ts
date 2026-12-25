import { BillingAppKeyPurpose, type PrismaClient } from '@prisma/client';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { verifyBillingActor } from '../../src/services/billing-actor.service.js';
import type { BillingActorEndpoint } from '../../src/services/billing-actor-audience.service.js';
import type { VerifiedBillingAppKey } from '../../src/services/billing-app-key.service.js';

const PUBLIC_BASE_URL = 'https://authentication.unlikeotherai.com';
const LEGACY_AUDIENCE = `${PUBLIC_BASE_URL}/billing/v1/effective-tariff`;

let privateKey: CryptoKey;
let unrelatedPrivateKey: CryptoKey;
let credential: VerifiedBillingAppKey;

const request = {
  product: 'deepwater',
  organisationId: 'org_1',
  teamId: 'team_1',
  userId: 'usr_1',
};

const envNames = ['PUBLIC_BASE_URL', 'BILLING_ACTOR_AUDIENCE_MODE'] as const;
const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]])) as Record<
  (typeof envNames)[number],
  string | undefined
>;

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE_URL;
  Reflect.deleteProperty(process.env, 'BILLING_ACTOR_AUDIENCE_MODE');

  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  unrelatedPrivateKey = (await generateKeyPair('RS256', { extractable: true })).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  Object.assign(jwk, { kid: 'ledger-actor-1', alg: 'RS256', use: 'sig' });
  credential = {
    id: 'key_1',
    purpose: BillingAppKeyPurpose.ENTITLEMENT,
    actorIssuer: 'https://ledger.unlikeotherai.com',
    actorAudience: LEGACY_AUDIENCE,
    actorKeyId: 'ledger-actor-1',
    actorPublicJwk: jwk,
    checkoutReturnOrigins: [],
    service: {
      id: 'service_1',
      identifier: 'deepwater',
      name: 'DeepWater',
    },
  };
});

afterAll(() => {
  for (const name of envNames) {
    const value = originalEnv[name];
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
});

async function actorToken(
  overrides: Record<string, unknown> = {},
  options: {
    issuer?: string;
    audience?: string;
    subject?: string;
    kid?: string;
    signingKey?: CryptoKey;
  } = {},
): Promise<string> {
  const now = 1_800_000_000;
  return new SignJWT({
    product: request.product,
    organisation_id: request.organisationId,
    team_id: request.teamId,
    tv: 4,
    ...overrides,
  })
    .setProtectedHeader({
      alg: 'RS256',
      kid: options.kid ?? 'ledger-actor-1',
      typ: 'uoa-actor+jwt',
    })
    .setIssuer(options.issuer ?? credential.actorIssuer)
    .setAudience(options.audience ?? LEGACY_AUDIENCE)
    .setSubject(options.subject ?? request.userId)
    .setJti('actor-jti-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(options.signingKey ?? privateKey);
}

function verify(token: string, endpoint: BillingActorEndpoint = '/billing/v1/effective-tariff') {
  // Audience/signature cases use a product whose assurance cutover has not
  // happened. Supply that authority explicitly; never consult a developer DB.
  const prisma = { enterpriseProductReadiness: { findUnique: async () => null },
    orgSsoPolicy: { findUnique: async () => null },
    user: { findFirst: async () => ({ id: 'usr_1' }) } } as unknown as PrismaClient;
  return verifyBillingActor({ token, credential, endpoint, request }, { now: () => 1_800_000_000, prisma });
}

describe('billing actor verification', () => {
  it('refuses a valid signature when the assurance authority cannot be read', async () => {
    const prisma = { enterpriseProductReadiness: { findUnique: async () => {
      throw new Error('fixture authority unavailable');
    } } } as unknown as PrismaClient;
    await expect(verifyBillingActor({ token: await actorToken(), credential,
      endpoint: '/billing/v1/effective-tariff', request }, { now: () => 1_800_000_000, prisma }))
      .rejects.toMatchObject({ statusCode: 503, message: 'ASSURANCE_AUTHORITY_UNAVAILABLE' });
  });

  it('applies current organisation SSO policy to an otherwise valid signed actor', async () => {
    const prisma = { enterpriseProductReadiness: { findUnique: async () => null },
      orgSsoPolicy: { findUnique: async () => ({ enforcement: 'required_for_all_members' }) },
    } as unknown as PrismaClient;
    await expect(verifyBillingActor({ token: await actorToken(), credential,
      endpoint: '/billing/v1/effective-tariff', request }, { now: () => 1_800_000_000, prisma }))
      .rejects.toMatchObject({ statusCode: 403, message: 'SSO_TEAM_REAUTH_REQUIRED' });
  });

  it('accepts a short-lived actor bound to the credential and request', async () => {
    const actor = await verify(await actorToken());
    expect(actor).toMatchObject({
      sub: 'usr_1',
      product: 'deepwater',
      organisation_id: 'org_1',
      team_id: 'team_1',
      tv: 4,
      jti: 'actor-jti-1',
    });
  });

  it('rejects actor/request identity mismatches', async () => {
    await expect(verify(await actorToken({ team_id: 'team_other' }))).rejects.toMatchObject({
      statusCode: 401,
      message: 'INVALID_BILLING_ACTOR',
    });
  });

  it('rejects assertions longer than sixty seconds', async () => {
    const now = 1_800_000_000;
    const token = await new SignJWT({
      product: request.product,
      organisation_id: request.organisationId,
      team_id: request.teamId,
      tv: 4,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'ledger-actor-1' })
      .setIssuer(credential.actorIssuer)
      .setAudience(LEGACY_AUDIENCE)
      .setSubject(request.userId)
      .setJti('actor-jti-long')
      .setIssuedAt(now)
      .setExpirationTime(now + 61)
      .sign(privateKey);

    await expect(verify(token)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('rejects a missing or invalid credential epoch', async () => {
    await expect(verify(await actorToken({ tv: undefined }))).rejects.toMatchObject({
      statusCode: 401,
      message: 'INVALID_BILLING_ACTOR',
    });
    await expect(verify(await actorToken({ tv: -1 }))).rejects.toMatchObject({
      statusCode: 401,
      message: 'INVALID_BILLING_ACTOR',
    });
  });

  it('rejects every credential or UOA identity binding mismatch', async () => {
    const tokens = await Promise.all([
      actorToken({}, { issuer: 'https://other-issuer.example.com' }),
      actorToken({}, { subject: 'usr_other' }),
      actorToken({}, { kid: 'other-kid' }),
      actorToken({}, { signingKey: unrelatedPrivateKey }),
      actorToken({ organisation_id: 'org_other' }),
    ]);

    for (const token of tokens) {
      await expect(verify(token)).rejects.toMatchObject({
        statusCode: 401,
        message: 'INVALID_BILLING_ACTOR',
      });
    }
  });

  it('rejects an audience belonging to neither this endpoint nor this deployment', async () => {
    await expect(
      verify(await actorToken({}, { audience: 'https://other-audience.example.com' })),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: 'BILLING_ACTOR_AUDIENCE_MISMATCH',
    });
  });
});

describe('billing actor endpoint audience', () => {
  it('accepts an assertion whose audience names the exact endpoint it is presented to', async () => {
    const token = await actorToken(
      {},
      { audience: `${PUBLIC_BASE_URL}/billing/v2/customer-statement` },
    );
    await expect(verify(token, '/billing/v2/customer-statement')).resolves.toMatchObject({
      sub: 'usr_1',
    });
  });

  it('refuses an endpoint-bound assertion replayed against a different endpoint', async () => {
    // The whole point: a read assertion must not spend at a funding endpoint
    // inside its sixty-second life.
    const token = await actorToken({}, { audience: `${PUBLIC_BASE_URL}/billing/v1/credits` });
    await expect(verify(token, '/billing/v1/credits/top-up-checkout')).rejects.toMatchObject({
      statusCode: 401,
      message: 'BILLING_ACTOR_AUDIENCE_MISMATCH',
    });
  });

  it('accepts the legacy constant audience at any endpoint while the deployment warns', async () => {
    process.env.BILLING_ACTOR_AUDIENCE_MODE = 'warn';
    try {
      await expect(
        verify(await actorToken(), '/billing/v1/cancellation/confirm'),
      ).resolves.toMatchObject({ sub: 'usr_1' });
    } finally {
      Reflect.deleteProperty(process.env, 'BILLING_ACTOR_AUDIENCE_MODE');
    }
  });

  it('defaults to warn when the deployment sets no mode', async () => {
    expect(process.env.BILLING_ACTOR_AUDIENCE_MODE).toBeUndefined();
    await expect(
      verify(await actorToken(), '/billing/v1/stripe/portal-session'),
    ).resolves.toMatchObject({ sub: 'usr_1' });
  });

  it('refuses the legacy constant audience once the deployment enforces', async () => {
    process.env.BILLING_ACTOR_AUDIENCE_MODE = 'enforce';
    try {
      await expect(
        verify(await actorToken(), '/billing/v1/cancellation/confirm'),
      ).rejects.toMatchObject({
        statusCode: 401,
        message: 'BILLING_ACTOR_AUDIENCE_MISMATCH',
      });
    } finally {
      Reflect.deleteProperty(process.env, 'BILLING_ACTOR_AUDIENCE_MODE');
    }
  });

  it('still accepts an endpoint-bound assertion under enforce', async () => {
    process.env.BILLING_ACTOR_AUDIENCE_MODE = 'enforce';
    try {
      const token = await actorToken(
        {},
        { audience: `${PUBLIC_BASE_URL}/billing/v1/cancellation/confirm` },
      );
      await expect(verify(token, '/billing/v1/cancellation/confirm')).resolves.toMatchObject({
        sub: 'usr_1',
      });
    } finally {
      Reflect.deleteProperty(process.env, 'BILLING_ACTOR_AUDIENCE_MODE');
    }
  });

  it('never honours a legacy audience pointing at another origin', async () => {
    const foreign: VerifiedBillingAppKey = {
      ...credential,
      actorAudience: 'https://attacker.example.com/billing/v1/effective-tariff',
    };
    const token = await actorToken(
      {},
      { audience: 'https://attacker.example.com/billing/v1/effective-tariff' },
    );
    await expect(
      verifyBillingActor(
        {
          token,
          credential: foreign,
          endpoint: '/billing/v1/credits',
          request,
        },
        { now: () => 1_800_000_000 },
      ),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: 'BILLING_ACTOR_AUDIENCE_MISMATCH',
    });
  });

  it('rejects an array audience even when it contains the endpoint', async () => {
    const now = 1_800_000_000;
    const token = await new SignJWT({
      product: request.product,
      organisation_id: request.organisationId,
      team_id: request.teamId,
      tv: 4,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'ledger-actor-1' })
      .setIssuer(credential.actorIssuer)
      .setAudience([`${PUBLIC_BASE_URL}/billing/v1/credits`, 'https://elsewhere.example.com'])
      .setSubject(request.userId)
      .setJti('actor-jti-array')
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(privateKey);

    await expect(verify(token, '/billing/v1/credits')).rejects.toMatchObject({
      statusCode: 401,
      message: 'INVALID_BILLING_ACTOR',
    });
  });
});

describe('billing actor agent connection grant admission', () => {
  const GRANT_ID = '11111111-1111-4111-8111-111111111111';
  const NOW = 1_800_000_000;
  const ACCESS_ENDPOINT: BillingActorEndpoint = '/billing/v1/organisation/access';
  const ACCESS_AUDIENCE = `${PUBLIC_BASE_URL}${ACCESS_ENDPOINT}`;

  const nessieCredential = (): VerifiedBillingAppKey => ({
    ...credential,
    purpose: BillingAppKeyPurpose.CUSTOMER_LIFECYCLE,
    actorIssuer: 'https://api.nessie.works',
    service: { id: 'service_nessie', identifier: 'nessie', name: 'Nessie' },
  });

  const nessieRequest = {
    product: 'nessie',
    organisationId: 'org_1',
    teamId: 'team_1',
    userId: 'usr_1',
  };

  function agentGrantPrisma(overrides: {
    grant?: Record<string, unknown> | null;
    ssoPolicy?: { enforcement: string; generation: number } | null;
    minimumAssuranceVersion?: number | null;
    userTwoFaEnabled?: boolean;
  } = {}) {
    const grant = overrides.grant === undefined ? {
      id: GRANT_ID,
      clientDomainId: 'cd_nessie',
      requestId: '22222222-2222-4222-8222-222222222222',
      connectionId: 'conn_1',
      sourceDomain: 'api.nessie.works',
      subjectId: 'usr_1',
      orgId: 'org_1',
      teamId: 'team_1',
      tokenVersion: 4,
      product: 'nessie',
      resource: 'https://api.nessie.works/mcp',
      allTeams: false,
      method: 'independent',
      connectionRef: null,
      connectionRevision: null,
      connectionGeneration: null,
      externalIdentityId: null,
      mfaSource: 'none',
      amr: ['pwd'],
      policyGeneration: overrides.ssoPolicy?.generation ?? 0,
      idleExpiresAt: new Date((NOW + 86_400) * 1000),
      createdAt: new Date((NOW - 3_600) * 1000),
      revokedAt: null,
    } : overrides.grant;
    return {
      $queryRaw: async () => [{ denied: false, bootstrap_closed: false }],
      agentConnectionGrant: { findUnique: async () => grant },
      organisation: { findUnique: async () => ({ agentConnectionMaxDays: null, twoFaPolicy: null }) },
      user: {
        findFirst: async () => ({
          lifecycleStatus: 'ACTIVE',
          accountExpiresAt: null,
          tokenVersion: 4,
          twoFaEnabled: overrides.userTwoFaEnabled ?? false,
        }),
        findUnique: async () => ({
          email: 'ada@example.com',
          domainRoles: [{ role: 'USER' }],
          orgMembers: [],
          teamMembers: [],
        }),
      },
      domainRole: { findUnique: async () => ({ role: 'USER' }) },
      orgSsoPolicy: { findUnique: async () => overrides.ssoPolicy ?? null },
      orgSsoConnection: {
        findUnique: async () => ({
          id: 'conn_sso_1',
          status: 'active',
          clientDomain: 'api.nessie.works',
          orgId: 'org_1',
          revision: 1,
          generation: 1,
        }),
      },
      externalIdentity: {
        findFirst: async () => ({
          domainClaimId: null,
          clientDomain: 'api.nessie.works',
          orgId: 'org_1',
        }),
        findUnique: async () => ({
          id: 'ext_1',
          status: 'ACTIVE',
          connectionId: 'conn_sso_1',
          userId: 'usr_1',
        }),
      },
      scimResourceLink: { findFirst: async () => null },
      organisationEmailDomain: { findFirst: async () => null },
      ban: { findMany: async () => [] },
      clientDomain: { findUnique: async () => ({ allowedEmailDomains: [], allowedEmails: [], twoFaPolicy: 'OPTIONAL' }) },
      domainSignatureSettings: { findUnique: async () => null },
      enterpriseProductReadiness: {
        findUnique: async () => (overrides.minimumAssuranceVersion === undefined
          ? { minimumAssuranceVersion: 1 }
          : overrides.minimumAssuranceVersion === null ? null : { minimumAssuranceVersion: overrides.minimumAssuranceVersion }),
      },
    } as unknown as PrismaClient;
  }

  async function nessieAgentToken(
    overrides: Record<string, unknown> = {},
    audience = ACCESS_AUDIENCE,
  ): Promise<string> {
    return actorToken(
      {
        product: 'nessie',
        organisation_id: nessieRequest.organisationId,
        team_id: nessieRequest.teamId,
        financial_scope: 'organisation',
        agent_grant: GRANT_ID,
        ...overrides,
      },
      { issuer: 'https://api.nessie.works', audience },
    );
  }

  it('admits a valid Nessie agent_grant on /billing/v1/organisation/access even with minimumAssuranceVersion enabled', async () => {
    const token = await nessieAgentToken();
    const actor = await verifyBillingActor(
      { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
      { now: () => NOW, prisma: agentGrantPrisma({ minimumAssuranceVersion: 1, userTwoFaEnabled: true }) },
    );
    expect(actor).toMatchObject({ sub: 'usr_1', product: 'nessie', agent_grant: GRANT_ID });
  });

  it('rejects agent_grant on every other billing endpoint', async () => {
    for (const endpoint of [
      '/billing/v1/organisation/overview',
      '/billing/v1/organisation/capabilities',
      '/billing/v1/credits/top-up-checkout',
      '/billing/v1/stripe/checkout-session',
      '/billing/v1/effective-tariff',
    ] as const) {
      const token = await nessieAgentToken({}, `${PUBLIC_BASE_URL}${endpoint}`);
      await expect(
        verifyBillingActor(
          { token, credential: nessieCredential(), endpoint, request: nessieRequest },
          { now: () => NOW, prisma: agentGrantPrisma() },
        ),
      ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_BILLING_ACTOR' });
    }
  });

  it('rejects agent_grant combined with assurance claims or null team_id', async () => {
    const combined = await nessieAgentToken({ assurance_ref: 'a'.repeat(40) });
    await expect(
      verifyBillingActor(
        { token: combined, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
        { now: () => NOW, prisma: agentGrantPrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_BILLING_ACTOR' });

    const withMethod = await nessieAgentToken({ auth_method: 'independent' });
    await expect(
      verifyBillingActor(
        { token: withMethod, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
        { now: () => NOW, prisma: agentGrantPrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_BILLING_ACTOR' });

    const nullTeam = await nessieAgentToken({ team_id: null });
    await expect(
      verifyBillingActor(
        {
          token: nullTeam,
          credential: nessieCredential(),
          endpoint: ACCESS_ENDPOINT,
          request: { ...nessieRequest, teamId: null },
        },
        { now: () => NOW, prisma: agentGrantPrisma() },
      ),
    ).rejects.toMatchObject({ statusCode: 401, message: 'INVALID_BILLING_ACTOR' });
  });

  it('rejects revoked, expired, or non-Nessie agent grants', async () => {
    const token = await nessieAgentToken();
    await expect(
      verifyBillingActor(
        { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
        { now: () => NOW, prisma: agentGrantPrisma({ grant: null }) },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'AGENT_GRANT_UNAVAILABLE' });

    await expect(
      verifyBillingActor(
        { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
        {
          now: () => NOW,
          prisma: agentGrantPrisma({
            grant: {
              id: GRANT_ID,
              clientDomainId: 'cd_nessie',
              requestId: '22222222-2222-4222-8222-222222222222',
              connectionId: 'conn_1',
              sourceDomain: 'api.nessie.works',
              subjectId: 'usr_1',
              orgId: 'org_1',
              teamId: 'team_1',
              tokenVersion: 4,
              product: 'nessie',
              resource: 'https://api.nessie.works/mcp',
              allTeams: false,
              method: 'independent',
              connectionRef: null,
              connectionRevision: null,
              connectionGeneration: null,
              externalIdentityId: null,
              mfaSource: 'none',
              amr: ['pwd'],
              policyGeneration: 0,
              idleExpiresAt: new Date((NOW - 10) * 1000),
              createdAt: new Date((NOW - 3_600) * 1000),
              revokedAt: null,
            },
          }),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'AGENT_GRANT_UNAVAILABLE' });
  });

  it('enforces target organisation SSO policy on agent_grant billing access actors', async () => {
    const token = await nessieAgentToken();
    await expect(
      verifyBillingActor(
        { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
        {
          now: () => NOW,
          prisma: agentGrantPrisma({ ssoPolicy: { enforcement: 'required_for_all_members', generation: 0 } }),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 403, message: 'SSO_TEAM_REAUTH_REQUIRED' });

    const ssoGrantPrisma = agentGrantPrisma({
      ssoPolicy: { enforcement: 'required_for_all_members', generation: 2 },
      grant: {
        id: GRANT_ID,
        clientDomainId: 'cd_nessie',
        requestId: '22222222-2222-4222-8222-222222222222',
        connectionId: 'conn_1',
        sourceDomain: 'api.nessie.works',
        subjectId: 'usr_1',
        orgId: 'org_1',
        teamId: 'team_1',
        tokenVersion: 4,
        product: 'nessie',
        resource: 'https://api.nessie.works/mcp',
        allTeams: false,
        method: 'sso',
        connectionRef: 'conn_sso_1',
        connectionRevision: 1,
        connectionGeneration: 1,
        externalIdentityId: 'ext_1',
        mfaSource: 'idp',
        amr: ['sso'],
        policyGeneration: 2,
        idleExpiresAt: new Date((NOW + 86_400) * 1000),
        createdAt: new Date((NOW - 3_600) * 1000),
        revokedAt: null,
      },
    });
    const actor = await verifyBillingActor(
      { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
      { now: () => NOW, prisma: ssoGrantPrisma },
    );
    expect(actor.agent_grant).toBe(GRANT_ID);
  });

  it('fails closed with 503 when no database store is available for agent_grant', async () => {
    const previousDb = process.env.DATABASE_URL;
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    try {
      const token = await nessieAgentToken();
      await expect(
        verifyBillingActor(
          { token, credential: nessieCredential(), endpoint: ACCESS_ENDPOINT, request: nessieRequest },
          { now: () => NOW },
        ),
      ).rejects.toMatchObject({ statusCode: 503, message: 'ASSURANCE_STORE_REQUIRED' });
    } finally {
      if (previousDb !== undefined) process.env.DATABASE_URL = previousDb;
    }
  });
});
