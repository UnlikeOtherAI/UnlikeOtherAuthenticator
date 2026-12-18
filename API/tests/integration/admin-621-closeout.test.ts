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
import { draftSchema } from '../../src/services/admin-onboarding-directory.service.js';
import { applyDraft, previewDraft } from '../../src/services/admin-onboarding.service.js';
import {
  getAdminDomain,
  getAdminDomains,
} from '../../src/services/internal-admin.service.domains.js';
import {
  getAdminOrganisations,
  updateAdminOrganisationMemberRole,
} from '../../src/services/internal-admin.service.organisations.js';
import { getAdminUsers } from '../../src/services/internal-admin.service.users.js';
import { searchAdmin } from '../../src/services/internal-admin.service.js';
import { acceptTeamInviteWithinTransaction } from '../../src/services/team-invite.service.acceptance.js';
import { resendTeamInvite } from '../../src/services/team-invite.service.resend.js';
import { validateConfigFields } from '../../src/services/config.service.js';
import {
  acknowledgeProductDeletion,
  beginEntityDeletion,
  executeEntityDeletion,
  getDeletionPreview,
} from '../../src/services/entity-deletion-job.service.js';

const domain = 'closeout.example.com';
const legacyDomain = 'legacy-unregistered.example.com';
const configUrl = 'https://' + domain + '/auth/config';
const actor = { userId: 'closeout-operator', tokenVersion: 0 };

describe.skipIf(!process.env.DATABASE_URL)('Phase 1 closeout admin & onboarding contracts', () => {
  let db: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  const capturedInvites: Array<{ to: string; token: string }> = [];

  beforeAll(async () => {
    db = (await createTestDb())!;
    vi.stubEnv('DATABASE_URL', db.databaseUrl);
    vi.stubEnv('DATABASE_ADMIN_URL', db.databaseUrl);
    vi.stubEnv('PUBLIC_BASE_URL', 'https://auth.example.com');

    const key = (await testConfigJwks()).keys[0];
    const service = await db.prisma.clientDomain.create({
      data: {
        domain,
        label: 'Closeout App',
        twoFaPolicy: 'REQUIRED',
        allowedRedirectUrls: ['https://closeout.example.com/callback'],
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
    vi.spyOn(mail, 'sendTeamInviteEmail').mockImplementation(async (params) => {
      const url = new URL(params.link);
      const token = url.searchParams.get('token') ?? url.searchParams.get('invite_token') ?? '';
      capturedInvites.push({ to: params.to, token });
    });

    const adminDomain = getAdminAuthDomain();
    await db.prisma.user.createMany({
      data: [
        {
          id: actor.userId,
          name: 'Platform Admin',
          email: 'operator@example.com',
          domain: adminDomain,
          userKey: `${adminDomain}:operator@example.com`,
        },
        {
          id: 'closeout-owner',
          name: 'Org Owner',
          email: 'owner@example.com',
          userKey: 'owner@example.com',
        },
        {
          id: 'closeout-member',
          name: 'Existing Member',
          email: 'existing@example.com',
          userKey: 'existing@example.com',
        },
      ],
    });
    await db.prisma.domainRole.create({
      data: { domain: adminDomain, userId: actor.userId, role: 'SUPERUSER' },
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await disconnectPrisma();
    vi.unstubAllEnvs();
    await db?.cleanup();
  });

  it('assigns explicit orgRole in onboarding, binds privileged invites to user_scope, blocks team resend, and enforces superuser epoch on role edits', async () => {
    const draft = draftSchema.parse({
      organisation: { name: 'Cadeom Customer', domain, ownerId: 'closeout-owner' },
      team: { name: 'Core Team' },
      people: [
        { email: 'existing@example.com', role: 'member', orgRole: 'admin' },
        { email: 'invited-admin@example.net', role: 'member', orgRole: 'admin' },
      ],
    });
    const plan = await previewDraft(draft);
    await expect(
      applyDraft(
        { draft, revision: plan.revision, requestId: randomUUID(), confirmAdmins: false },
        actor,
      ),
    ).rejects.toThrow();

    const applied = await applyDraft(
      { draft, revision: plan.revision, requestId: randomUUID(), confirmAdmins: true },
      actor,
    );
    expect(applied.failed).toEqual([]);

    const existingMembership = await db.prisma.orgMember.findUniqueOrThrow({
      where: {
        orgId_userId: { orgId: applied.target.orgId, userId: 'closeout-member' },
      },
    });
    expect(existingMembership.role).toBe('admin');

    const storedInvite = await db.prisma.teamInvite.findFirstOrThrow({
      where: { orgId: applied.target.orgId, email: 'invited-admin@example.net' },
    });
    expect(storedInvite.orgRole).toBe('admin');
    expect(storedInvite.expectedUserKey).toBe('invited-admin@example.net');

    const parsedConfig = validateConfigFields(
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

    // Team-level resend without org admin authority must be refused on privileged invites.
    await expect(
      resendTeamInvite(
        {
          orgId: applied.target.orgId,
          teamId: applied.target.teamId,
          inviteId: storedInvite.id,
          domain,
          config: parsedConfig,
          configUrl,
        },
        { prisma: db.prisma, inviterPrisma: db.prisma },
      ),
    ).rejects.toThrow();

    // A different-scope account sharing the same email cannot claim a privileged invite.
    const wrongScopeUser = await db.prisma.user.create({
      data: {
        id: 'wrong-scope-invitee',
        name: 'Wrong Scope',
        email: 'invited-admin@example.net',
        domain: 'other-domain.example.com',
        userKey: 'other-domain.example.com:invited-admin@example.net',
      },
    });
    await expect(
      db.prisma.$transaction((tx) =>
        acceptTeamInviteWithinTransaction({
          prisma: tx,
          teamInviteId: storedInvite.id,
          userId: wrongScopeUser.id,
          config: parsedConfig,
          now: new Date(),
        }),
      ),
    ).rejects.toThrow();

    // The matching global-scope identity succeeds and receives org role 'admin'.
    const invitee = await db.prisma.user.create({
      data: {
        id: 'closeout-invitee',
        name: 'Invited Org Admin',
        email: 'invited-admin@example.net',
        userKey: 'invited-admin@example.net',
      },
    });
    await db.prisma.$transaction((tx) =>
      acceptTeamInviteWithinTransaction({
        prisma: tx,
        teamInviteId: storedInvite.id,
        userId: invitee.id,
        config: parsedConfig,
        now: new Date(),
      }),
    );
    const acceptedMembership = await db.prisma.orgMember.findUniqueOrThrow({
      where: {
        orgId_userId: { orgId: applied.target.orgId, userId: invitee.id },
      },
    });
    expect(acceptedMembership.role).toBe('admin');

    const adminActor = {
      via: 'admin_superuser' as const,
      userId: actor.userId,
      email: 'operator@example.com',
      tokenVersion: actor.tokenVersion,
    };

    // Stale tokenVersion must be refused inside the transaction.
    await expect(
      updateAdminOrganisationMemberRole({
        orgId: applied.target.orgId,
        userId: 'closeout-member',
        role: 'member',
        actor: { ...adminActor, tokenVersion: actor.tokenVersion + 1 },
      }),
    ).rejects.toThrow();

    await updateAdminOrganisationMemberRole({
      orgId: applied.target.orgId,
      userId: 'closeout-member',
      role: 'member',
      actor: adminActor,
    });
    const demoted = await db.prisma.orgMember.findUniqueOrThrow({
      where: {
        orgId_userId: { orgId: applied.target.orgId, userId: 'closeout-member' },
      },
    });
    expect(demoted.role).toBe('member');

    // Onboarding must block promoting an already-active org member (directing to role editor).
    const promoteAttempt = await previewDraft(
      draftSchema.parse({
        organisation: { id: applied.target.orgId },
        team: { id: applied.target.teamId },
        people: [{ email: 'existing@example.com', role: 'member', orgRole: 'admin' }],
      }),
    );
    expect(promoteAttempt.rows[0].action).toBe('blocked');

    await expect(
      updateAdminOrganisationMemberRole({
        orgId: applied.target.orgId,
        userId: 'closeout-owner',
        role: 'member',
        actor: adminActor,
      }),
    ).rejects.toThrow();
  });

  it('exposes service domain, configured 2FA policy, server-side search (including independent team search), and handles deleted tombstones safely', async () => {
    const seededOrg = await db.prisma.organisation.create({
      data: {
        name: 'Directory Search Org',
        slug: `search-${randomUUID().slice(0, 8)}`,
        domain,
        ownerId: 'closeout-owner',
      },
    });
    await db.prisma.orgMember.create({
      data: { orgId: seededOrg.id, userId: 'closeout-owner', role: 'owner' },
    });
    await db.prisma.team.create({
      data: {
        orgId: seededOrg.id,
        name: 'UniqueQuantumTeam',
        slug: 'unique-quantum-team',
        isDefault: true,
      },
    });

    const legacyOrg = await db.prisma.organisation.create({
      data: {
        name: 'Legacy Demo',
        slug: `legacy-${randomUUID().slice(0, 8)}`,
        domain: legacyDomain,
        ownerId: 'closeout-owner',
      },
    });
    await db.prisma.orgMember.create({
      data: { orgId: legacyOrg.id, userId: 'closeout-owner', role: 'owner' },
    });

    // Retained deleted tombstone on the admin domain must never crash getAdminDomain with 401.
    await db.prisma.user.create({
      data: {
        name: null,
        email: null,
        userKey: null,
        domain: getAdminAuthDomain(),
        lifecycleStatus: 'DELETED',
      },
    });

    const orgsByDomain = await getAdminOrganisations(50, { q: 'Directory Search Org', domain });
    expect(orgsByDomain).toHaveLength(1);
    expect(orgsByDomain[0]).toMatchObject({
      domain,
      domainLabel: 'Closeout App',
      domainTwoFaPolicy: 'required',
      effectiveTwoFaPolicy: 'required',
    });

    const orgsByLabel = await getAdminOrganisations(50, { q: 'Closeout App' });
    expect(orgsByLabel.some((o) => o.id === seededOrg.id)).toBe(true);

    const teamHits = await searchAdmin('UniqueQuantumTeam');
    expect(teamHits.some((item) => item.type === 'team' && item.team.name === 'UniqueQuantumTeam')).toBe(true);

    const usersFiltered = await getAdminUsers(50, false, { q: 'operator@example.com' });
    expect(usersFiltered).toHaveLength(1);
    expect(usersFiltered[0].userDomain).toBe(getAdminAuthDomain());

    const usersDomainAndQ = await getAdminUsers(50, false, {
      q: 'operator@example.com',
      domain: getAdminAuthDomain(),
    });
    expect(usersDomainAndQ).toHaveLength(1);
    const usersWrongDomain = await getAdminUsers(50, false, {
      q: 'operator@example.com',
      domain,
    });
    expect(usersWrongDomain).toHaveLength(0);

    const domains = await getAdminDomains(50);
    const adminService = domains.find((d) => d.name === getAdminAuthDomain());
    const legacyService = domains.find((d) => d.name === legacyDomain);
    expect(adminService).toMatchObject({ kind: 'platform_admin', isInternalPlatform: true, twoFaPolicy: 'off', users: 1 });
    expect(legacyService).toMatchObject({ kind: 'unregistered', registered: false, orgs: 1 });

    const adminDetail = await getAdminDomain(getAdminAuthDomain());
    expect(adminDetail?.domain.isInternalPlatform).toBe(true);
    expect(adminDetail?.domain.twoFaPolicy).toBe('off');
    expect(adminDetail?.users).toHaveLength(1);
    expect(adminDetail?.users[0].id).toBe(actor.userId);
  });

  it('includes human-readable candidate identities in deletion preview and strips PII on completion', async () => {
    const exclusiveUser = await db.prisma.user.create({
      data: {
        name: 'Disposable Member',
        email: 'disposable@example.com',
        userKey: 'disposable@example.com',
      },
    });
    const org = await db.prisma.organisation.create({
      data: {
        name: 'Disposable Org',
        slug: `disposable-${randomUUID().slice(0, 8)}`,
        domain,
        ownerId: exclusiveUser.id,
      },
    });
    const team = await db.prisma.team.create({
      data: { orgId: org.id, name: 'Default', slug: 'default', isDefault: true },
    });
    await db.prisma.orgMember.create({
      data: { orgId: org.id, userId: exclusiveUser.id, role: 'owner' },
    });
    await db.prisma.teamMember.create({
      data: { teamId: team.id, userId: exclusiveUser.id, teamRole: 'admin' },
    });

    const preview = await getDeletionPreview('ORGANISATION', org.id, 'RETAIN_REFERENCE');
    expect(preview.domain).toBe(domain);
    const candidate = preview.candidates.find((c) => c.id === exclusiveUser.id);
    expect(candidate).toMatchObject({
      id: exclusiveUser.id,
      name: 'Disposable Member',
      email: 'disposable@example.com',
    });

    const job = await beginEntityDeletion({
      scope: 'ORGANISATION',
      id: org.id,
      mode: 'RETAIN_REFERENCE',
      actor,
      previewDigest: preview.digest,
      confirmation: preview.confirmation,
      accountsToDelete: [exclusiveUser.id],
      requestKey: randomUUID(),
    });
    // Candidate PII (name/email) must be stripped before persisting the job record.
    expect(JSON.stringify(job.preview)).not.toContain('disposable@example.com');
    expect(JSON.stringify(job.preview)).not.toContain('Disposable Member');
    for (const participant of job.participants) {
      await acknowledgeProductDeletion({
        clientDomainId: participant.clientDomainId,
        jobId: job.id,
        revision: job.revision,
        outcome: 'PURGED',
      });
    }
    await executeEntityDeletion(job.id, actor);
    const storedJob = await db.prisma.entityDeletionJob.findUniqueOrThrow({ where: { id: job.id } });
    const storedJson = JSON.stringify(storedJob.preview);
    expect(storedJson).not.toContain('disposable@example.com');
    expect(storedJson).not.toContain('Disposable Member');
  });
});
