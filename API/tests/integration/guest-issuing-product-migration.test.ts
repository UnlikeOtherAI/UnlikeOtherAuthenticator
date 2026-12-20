import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDb } from '../helpers/test-db.js';

/**
 * `20261220230000_guest_issuing_product` over the rows production held when it first shipped.
 *
 * Its first version backfilled existing guest rows with an UPDATE and then added CHECK constraints
 * in the same transaction. Against production that UPDATE fired the deferred `billing_seat_refresh`
 * trigger, and Postgres refused the following ALTER TABLE (55006, "pending trigger events"). A fresh
 * test database has no guest rows, so every suite passed. This replays the SHIPPED file, in one
 * transaction as `prisma migrate deploy` runs it, with the triggers in place and guest rows beneath.
 */

const hasDatabase = Boolean(process.env.DATABASE_URL);
const apiRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const migrationSql = path.join(apiRootDir, 'prisma', 'migrations', '20261220230000_guest_issuing_product', 'migration.sql');

describe.skipIf(!hasDatabase)('guest issuing product migration', () => {
  let handle: Awaited<ReturnType<typeof createTestDb>>;
  let inviteId: string;
  let memberId: string;

  beforeAll(async () => {
    handle = await createTestDb();
    if (!handle) throw new Error('DATABASE_URL is required for DB-backed tests');
    const { prisma } = handle;

    // The schema arrives fully migrated: take this migration's columns away, then seed beneath it.
    await prisma.$executeRawUnsafe('ALTER TABLE "team_invites" DROP COLUMN "issuer_domain"');
    await prisma.$executeRawUnsafe('ALTER TABLE "team_members" DROP COLUMN "guest_domain"');

    const owner = await prisma.user.create({
      data: { email: 'owner@example.com', userKey: 'owner@example.com' }, select: { id: true },
    });
    const guest = await prisma.user.create({
      data: { email: 'guest@outside.example', userKey: 'guest@outside.example' }, select: { id: true },
    });
    const org = await prisma.organisation.create({
      data: { domain: 'owner-product.example', name: 'Guest Org', slug: 'guest-org', ownerId: owner.id },
      select: { id: true },
    });
    await prisma.orgMember.create({ data: { orgId: org.id, userId: owner.id, role: 'owner' }, select: { id: true } });
    await prisma.orgMember.create({ data: { orgId: org.id, userId: guest.id, role: 'guest' }, select: { id: true } });
    const team = await prisma.team.create({
      data: { orgId: org.id, name: 'Client Work', slug: 'client-work' }, select: { id: true },
    });
    await prisma.teamMember.create({ data: { teamId: team.id, userId: owner.id, teamRole: 'owner' }, select: { id: true } });
    memberId = (await prisma.teamMember.create({
      data: { teamId: team.id, userId: guest.id, teamRole: 'guest' }, select: { id: true },
    })).id;
    const now = new Date();
    inviteId = (await prisma.teamInvite.create({
      data: {
        orgId: org.id, teamId: team.id, email: 'guest@outside.example', teamRole: 'guest',
        acceptedUserId: guest.id, acceptedAt: now, invitedByUserId: owner.id, lastSentAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      select: { id: true },
    })).id;
  });

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  it('applies over existing guest rows with every trigger in place, and rewrites none of them', async () => {
    const triggers = await handle.prisma.$queryRawUnsafe<Array<{ tgname: string }>>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'team_invites'::regclass AND tgname = 'billing_seat_refresh'`,
    );
    expect(triggers).toHaveLength(1);

    execFileSync(
      process.execPath,
      [createRequire(import.meta.url).resolve('prisma/build/index.js'), 'db', 'execute', '--file', migrationSql,
        '--schema', 'prisma/schema.prisma'],
      { cwd: apiRootDir, env: { ...process.env, DATABASE_URL: handle.databaseUrl }, stdio: 'pipe' },
    );

    await expect(handle.prisma.teamInvite.findUniqueOrThrow({ where: { id: inviteId }, select: { issuerDomain: true } }))
      .resolves.toEqual({ issuerDomain: null });
    await expect(handle.prisma.teamMember.findUniqueOrThrow({ where: { id: memberId }, select: { guestDomain: true } }))
      .resolves.toEqual({ guestDomain: null });
  });
});
