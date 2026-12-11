import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { digestRefreshClientId } from '../../src/services/refresh-token-replay.service.js';
import { createTestDb } from '../helpers/test-db.js';

const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabase)('refresh client credential digest migration', () => {
  let handle: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    handle = await createTestDb();
    if (!handle) throw new Error('DATABASE_URL is required for migration tests');
  });

  afterAll(async () => {
    await handle?.cleanup();
  });

  beforeEach(async () => {
    await handle.prisma.debugLoginGrant.deleteMany();
    await handle.prisma.refreshToken.deleteMany();
    await handle.prisma.user.deleteMany();
  });

  it('replaces plaintext refresh and debug-grant bindings with stable digests', async () => {
    const user = await handle.prisma.user.create({
      data: { email: 'digest-migration@example.com', userKey: 'digest-migration@example.com' },
    });
    const clientId = 'plaintext-domain-bearer';
    const expiresAt = new Date(Date.now() + 60_000);
    await handle.prisma.refreshToken.create({ data: {
      tokenHash: randomUUID(), familyId: randomUUID(), userId: user.id,
      domain: 'client.example.com', clientId, configUrl: 'https://client.example.com/config',
      expiresAt,
    } });
    await handle.prisma.debugLoginGrant.create({ data: {
      tokenHash: randomUUID(), sourceFamilyId: randomUUID(), userId: user.id, tokenVersion: 0,
      domain: 'client.example.com', clientId, configUrl: 'https://client.example.com/config', expiresAt,
    } });

    const sql = await readFile(new URL('../../prisma/migrations/20261211110000_digest_refresh_client_credentials/migration.sql', import.meta.url), 'utf8');
    for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
      await handle.prisma.$executeRawUnsafe(statement);
    }

    const refresh = await handle.prisma.refreshToken.findFirstOrThrow();
    const debug = await handle.prisma.debugLoginGrant.findFirstOrThrow();
    expect(refresh.clientId).toBe(digestRefreshClientId(clientId));
    expect(debug.clientId).toBe(digestRefreshClientId(clientId));
    expect(refresh.clientId).not.toBe(clientId);
    expect(debug.clientId).not.toBe(clientId);
  });
});
