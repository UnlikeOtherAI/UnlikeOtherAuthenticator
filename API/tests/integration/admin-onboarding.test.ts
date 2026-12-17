import { verifyEmailToken } from '../../src/services/auth-verify-email.service.js';
import { loadService } from '../../src/services/admin-onboarding-directory.service.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../helpers/test-db.js';
import { getAdminAuthDomain } from '../../src/config/env.js';
import { disconnectPrisma } from '../../src/db/prisma.js';
import * as source from '../../src/services/config-jwt-source.service.js';
import * as mail from '../../src/services/email.service.js';
import {
  baseClientConfigPayload,
  signTestConfigJwt,
  testConfigJwks,
  TEST_CONFIG_KID,
} from '../helpers/test-config.js';
import {
  draftSchema,
  searchDirectory,
} from '../../src/services/admin-onboarding-directory.service.js';
import {
  applyDraft,
  previewDraft,
  onboardingStatus,
} from '../../src/services/admin-onboarding.service.js';

const domain = 'client.example.com';
const configUrl = 'https://' + domain + '/auth/config';
const actor = { userId: 'operator', tokenVersion: 0 };
const draft = draftSchema.parse({
  organisation: { name: 'Example', domain, ownerId: 'owner' },
  team: { name: 'Planning' },
  people: [
    { email: 'member@example.com', role: 'admin' },
    { email: 'invitee@example.net', role: 'member' },
  ],
});
describe.skipIf(!process.env.DATABASE_URL)('Onboarding with public registration off', () => {
  let db: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  beforeAll(async () => {
    db = (await createTestDb())!;
    vi.stubEnv('DATABASE_URL', db.databaseUrl);
    vi.stubEnv('DATABASE_ADMIN_URL', db.databaseUrl);
    vi.stubEnv('PUBLIC_BASE_URL', 'https://auth.example.com');
    const key = (await testConfigJwks()).keys[0];
    const service = await db.prisma.clientDomain.create({
      data: {
        domain,
        label: 'Example',
        jwks: {
          create: {
            kid: TEST_CONFIG_KID,
            jwk: JSON.parse(JSON.stringify(key)),
            fingerprint: randomUUID(),
          },
        },
      },
    });
    await db.prisma.clientDomainIntegrationRequest.create({
      data: {
        domain,
        clientDomainId: service.id,
        status: 'ACCEPTED',
        configUrl,
        contactEmail: 'operator@example.com',
        kid: TEST_CONFIG_KID,
        jwksUrl: 'https://' + domain + '/jwks',
        jwkFingerprint: randomUUID(),
        publicJwk: JSON.parse(JSON.stringify(key)),
      },
    });
    const signed = await signTestConfigJwt(
      baseClientConfigPayload({
        domain,
        allow_registration: false,
        user_scope: 'global',
        org_features: {
          enabled: true,
          backend_org_management: true,
          allow_user_create_org: false,
          auto_create_personal_org_on_first_login: false,
        },
      }),
    );
    vi.spyOn(source, 'readConfigJwtFromTrustedSource').mockResolvedValue(signed);
    vi.spyOn(mail, 'sendTeamInviteEmail').mockResolvedValue(undefined);
    await db.prisma.user.createMany({
      data: ['operator', 'owner', 'member'].map((id) => ({
        id,
        email: id + '@example.com',
        userKey: id + '@example.com',
      })),
    });
    await db.prisma.domainRole.create({
      data: { domain: getAdminAuthDomain(), userId: actor.userId, role: 'SUPERUSER' },
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await disconnectPrisma();
    vi.unstubAllEnvs();
    await db?.cleanup();
  });
  it('creates the reviewed organisation and team once, grants only the selected role and queues only the new recipient', async () => {
    const plan = await previewDraft(draft);
    expect(plan.rows.map((r) => r.action)).toEqual(['add', 'invite']);
    expect(await db.prisma.organisation.count()).toBe(0);
    expect(mail.sendTeamInviteEmail).not.toHaveBeenCalled();
    const request = {
      draft,
      revision: plan.revision,
      requestId: randomUUID(),
      confirmAdmins: true,
    };
    await expect(applyDraft({ ...request, confirmAdmins: false }, actor)).rejects.toThrow();
    await expect(applyDraft(request, { ...actor, tokenVersion: 1 })).rejects.toThrow();
    expect(await db.prisma.organisation.count()).toBe(0);
    const result = await applyDraft(request, actor);
    expect(result.failed).toEqual([]);
    expect(result.target).toMatchObject({ added: 1, invitations: 1 });
    expect(mail.sendTeamInviteEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'invitee@example.net' }),
    );
    expect(await db.prisma.teamMember.count({ where: { userId: 'member' } })).toBe(2);
    expect(
      await db.prisma.teamMember.count({
        where: { teamId: result.target.teamId, userId: 'member', teamRole: 'admin' },
      }),
    ).toBe(1);
    expect(await db.prisma.user.count({ where: { email: 'invitee@example.net' } })).toBe(0);
    expect(await onboardingStatus(actor, request.requestId)).toEqual({
      committed: true,
      target: result.target,
    });
    await expect(applyDraft(request, actor)).rejects.toThrow();
    expect(await db.prisma.organisation.count()).toBe(1);
    expect(mail.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
    const selected = {
      organisation: { id: result.target.orgId },
      team: { id: result.target.teamId },
      people: draft.people,
    };
    const next = await previewDraft(selected);
    expect(next.rows.map((r) => r.action)).toEqual(['skip', 'resend']);
    const matches = await searchDirectory({ kind: 'organisation', term: 'owner@' });
    expect(matches.items[0]).toMatchObject({ id: result.target.orgId, domain });
    expect(
      (await searchDirectory({ kind: 'team', orgId: result.target.orgId, term: 'Plan' })).total,
    ).toBe(1);
    const changed = {
      ...selected,
      people: [{ email: 'new@example.net', role: 'member' as const }],
    };
    const fresh = await previewDraft(changed);
    await db.prisma.user.create({ data: { email: 'new@example.net', userKey: 'new@example.net' } });
    await expect(
      applyDraft(
        { ...request, requestId: randomUUID(), draft: changed, revision: fresh.revision },
        actor,
      ),
    ).rejects.toThrow();
    expect(mail.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
    vi.mocked(mail.sendTeamInviteEmail).mockRejectedValueOnce(new Error('Unavailable'));
    const partial = await applyDraft(
      { ...request, draft: selected, revision: next.revision, requestId: randomUUID() },
      actor,
    );
    expect(partial.failed).toEqual(['invitee@example.net']);
    const retry = await previewDraft(selected);
    const recovered = await applyDraft(
      { ...request, draft: selected, revision: retry.revision, requestId: randomUUID() },
      actor,
    );
    expect(recovered.failed).toEqual([]);
    const message = vi.mocked(mail.sendTeamInviteEmail).mock.calls.at(-1)?.[0];
    if (!message) throw Error('Invitation missing');
    const url = new URL(message.link);
    const token =
      url.searchParams.get('token') ?? decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
    const { config } = await loadService(domain, db.prisma);
    expect(config.allow_registration).toBe(false);
    const proof = { config, configUrl, token, password: randomUUID() + 'aA7!' };
    const verified = await verifyEmailToken(proof, { prisma: db.prisma });
    expect(verified.acceptedInvite).toBeTruthy();
    expect(
      await db.prisma.teamMember.count({
        where: {
          userId: verified.userId,
          teamId: result.target.teamId,
          status: 'ACTIVE',
          teamRole: 'member',
        },
      }),
    ).toEqual(1);
    await expect(verifyEmailToken(proof, { prisma: db.prisma })).rejects.toThrow();
    expect(await db.prisma.organisation.count()).toBe(1);
  });
});
