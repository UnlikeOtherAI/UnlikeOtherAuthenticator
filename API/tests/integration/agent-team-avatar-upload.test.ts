import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { seedDomainSecret } from '../helpers/domain-secret.js';
import { expectJsonError } from '../helpers/error-response.js';
import { createTestDb } from '../helpers/test-db.js';
import { baseClientConfigPayload, createTestConfigFetchHandler, signTestConfigJwt } from '../helpers/test-config.js';

const domain = 'api.nessie.works';
const baseUrl = 'https://authentication.unlikeotherai.com';
const configUrl = `https://${domain}/auth-config`;
const keysUrl = `https://${domain}/jwks`;
const orgId = 'avatar-grant-org';
const teamId = 'avatar-grant-team';
const subject = 'avatar-grant-user';
const teamPath = `/org/organisations/${orgId}/teams/${teamId}`;
const avatarPath = `${teamPath}/avatar`;
const avatarAudience = `${baseUrl}${avatarPath}`;
const issuePath = '/auth/agent-grants';
const assurance = randomBytes(32).toString('base64url');
// One complete 1×1 PNG, used for the byte-for-byte public readback.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64');

vi.mock('node:dns/promises', async (importOriginal) => {
  const dns = await importOriginal<typeof import('node:dns/promises')>();
  return {
    ...dns,
    lookup: (host: string, options?: { all?: boolean }) => host === 'api.nessie.works'
      ? Promise.resolve(options?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 })
      : dns.lookup(host, options),
  };
});

describe.skipIf(!process.env.DATABASE_URL)('agent team avatar upload', () => {
  let database: NonNullable<Awaited<ReturnType<typeof createTestDb>>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let key: KeyLike;
  let auth: string;
  let address: string;
  const httpFetch = globalThis.fetch;

  beforeAll(async () => {
    database = (await createTestDb())!;
    const db = database.prisma;
    vi.stubEnv('DATABASE_URL', database.databaseUrl);
    vi.stubEnv('PUBLIC_BASE_URL', baseUrl);
    auth = `Bearer ${await seedDomainSecret(db, domain)}`;
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw(Prisma.sql`INSERT INTO users (id, email, user_key, name) VALUES
        (${subject}, 'avatar-grant@example.com', 'avatar-grant@example.com', 'Avatar Manager'),
        ('avatar-org-owner', 'avatar-org-owner@example.com', 'avatar-org-owner@example.com', 'Owner')`);
      await tx.$executeRaw(Prisma.sql`INSERT INTO organisations (id, domain, name, slug, owner_id, updated_at)
        VALUES (${orgId}, ${domain}, 'Avatar Org', 'avatar-grant', 'avatar-org-owner', CURRENT_TIMESTAMP)`);
      await tx.$executeRaw(Prisma.sql`INSERT INTO teams (id, org_id, name, slug, updated_at)
        VALUES (${teamId}, ${orgId}, 'Avatar Team', 'avatar-grant', CURRENT_TIMESTAMP)`);
      await tx.$executeRaw(Prisma.sql`INSERT INTO org_members (id, org_id, user_id, domain, role, updated_at) VALUES
        ('avatar-org-member', ${orgId}, ${subject}, ${domain}, 'member', CURRENT_TIMESTAMP),
        ('avatar-owner-member', ${orgId}, 'avatar-org-owner', ${domain}, 'owner', CURRENT_TIMESTAMP)`);
      await tx.$executeRaw(Prisma.sql`INSERT INTO team_members (id, team_id, user_id, team_role, updated_at)
        VALUES ('avatar-team-member', ${teamId}, ${subject}, 'admin', CURRENT_TIMESTAMP)`);
      await tx.domainRole.create({ data: { domain, userId: subject, role: 'USER' } });
    });
    const familyId = randomUUID();
    const expiresAt = new Date(Date.now() + 600_000);
    await db.refreshToken.create({ data: { tokenHash: randomBytes(32).toString('hex'), familyId,
      userId: subject, clientId: domain, configUrl, domain, orgId, teamId, expiresAt } });
    await db.sessionAssurance.create({ data: {
      referenceHash: createHash('sha256').update(assurance).digest('hex'), userId: subject,
      credentialEpoch: 0, clientDomain: domain, orgId, teamId, familyId, method: 'independent',
      observedAt: new Date(), mfaSource: 'none', amr: ['password'], expiresAt,
    } });
    const pair = await generateKeyPair('RS256');
    key = pair.privateKey;
    const jwk = { ...await exportJWK(pair.publicKey), kid: 'avatar-source', alg: 'RS256', use: 'sig' };
    const config = await signTestConfigJwt(baseClientConfigPayload({ domain, jwks_url: keysUrl,
      redirect_urls: [`https://${domain}/callback`], org_features: { enabled: true } }));
    const fetchConfig = await createTestConfigFetchHandler({ [configUrl]: config });
    vi.stubGlobal('fetch', (input: string | URL | Request) => String(input) === keysUrl
      ? Promise.resolve(Response.json({ keys: [jwk] })) : fetchConfig(input));
    app = await createApp();
    address = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await database?.cleanup();
  });

  function assertion(aud: string, evidence: Record<string, unknown>, active = { orgId, teamId }) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ source_domain: domain, tv: 0, active, ...evidence })
      .setProtectedHeader({ alg: 'RS256', kid: 'avatar-source' })
      .setIssuer(domain).setSubject(subject).setAudience(aud).setJti(randomUUID())
      .setIssuedAt(now).setExpirationTime(now + 45).sign(key);
  }

  async function issue(opts: { team_avatar_upload?: boolean; all_teams?: boolean; request_id?: string; product?: string } = {}) {
    const request_id = opts.request_id ?? randomUUID();
    return app.inject({
      method: 'POST', url: `${issuePath}?config_url=${encodeURIComponent(configUrl)}`,
      headers: { authorization: auth },
      payload: {
        request_id, connection_id: 'avatar-mcp', product: 'nessie', resource: `https://${domain}/mcp`,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        subject_token: await assertion(`${baseUrl}${issuePath}`, { assurance_ref: assurance }), ...opts,
      },
    });
  }

  async function issueUploadGrant(requestId = randomUUID()) {
    const result = await issue({ team_avatar_upload: true, request_id: requestId });
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json()).toMatchObject({ all_teams: false, team_avatar_upload: true });
    return result.json<{ grant_handle: string }>().grant_handle;
  }

  const grantAssertion = (handle: string, aud = avatarAudience, active = { orgId, teamId }) =>
    assertion(aud, { agent_grant: handle }, active);

  function orgRequest(method: 'PUT' | 'GET' | 'DELETE' | 'POST', path: string, token: string, data = png) {
    const boundary = 'avatar-grant-test';
    return app.inject({
      method, url: `${path}?domain=${domain}&config_url=${encodeURIComponent(configUrl)}`,
      headers: { authorization: auth, 'x-uoa-subject-assertion': token,
        ...(method === 'PUT' ? { 'content-type': `multipart/form-data; boundary=${boundary}` } : {}) },
      payload: method === 'PUT' ? Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="avatar.png"\r\nContent-Type: image/png\r\n\r\n`),
        data, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]) : undefined,
    });
  }

  it('requires new exact-team consent and keeps ordinary grants read-only on /org', async () => {
    const requestId = randomUUID();
    for (const allTeams of [false, true]) {
      const ordinary = await issue({ all_teams: allTeams, ...(allTeams ? {} : { request_id: requestId }) });
      expect(ordinary.statusCode, ordinary.body).toBe(201);
      expect(ordinary.json()).toMatchObject({ team_avatar_upload: false });
      const handle = ordinary.json<{ grant_handle: string }>().grant_handle;
      const read = await orgRequest('GET', teamPath, await grantAssertion(handle, `${baseUrl}/org`));
      expect(read.statusCode, read.body).toBe(200);
      const blocked = await orgRequest('PUT', avatarPath, await grantAssertion(handle));
      expect(blocked.statusCode, blocked.body).toBe(403);
      expectJsonError(blocked.json());
    }
    expect((await issue({ request_id: requestId, team_avatar_upload: true })).statusCode).toBe(409);
    expect((await issue({ all_teams: true, team_avatar_upload: true })).statusCode).toBe(400);
    expect((await issue({ product: 'other-product', team_avatar_upload: true })).statusCode).toBe(400);
  });

  it('stores the same bytes and refuses replay and proofs for other methods or paths', async () => {
    const handle = await issueUploadGrant();
    const signed = await grantAssertion(handle);
    const form = new FormData();
    form.set('file', new Blob([Uint8Array.from(png)], { type: 'image/png' }), 'avatar.png');
    const url = `${address}${avatarPath}?domain=${domain}&config_url=${encodeURIComponent(configUrl)}`;
    const result = await httpFetch(url, { method: 'PUT', body: form,
      headers: { authorization: auth, 'x-uoa-subject-assertion': signed } });
    const uploaded: unknown = await result.json();
    expect(result.status, JSON.stringify(uploaded)).toBe(200);
    expect(uploaded).toMatchObject({ ok: true, avatar: { content_type: 'image/png', size_bytes: png.length } });
    const publicRead = await httpFetch(`${address}/teams/${teamId}/avatar`);
    expect(Buffer.from(await publicRead.arrayBuffer()).equals(png)).toBe(true);

    const replay = await orgRequest('PUT', avatarPath, signed);
    expect(replay.statusCode, replay.body).toBe(401);
    expectJsonError(replay.json());
    for (const [method, path] of [
      ['DELETE', avatarPath], ['GET', avatarPath], ['GET', teamPath], ['POST', `/org/organisations/${orgId}/teams`],
    ] as const) {
      expect((await orgRequest(method, path, await grantAssertion(handle))).statusCode).toBe(401);
      if (method !== 'GET') {
        expect((await orgRequest(method, path, await grantAssertion(handle, `${baseUrl}/org`))).statusCode).toBe(401);
      }
    }
    expect((await orgRequest('PUT', avatarPath, await grantAssertion(handle, `${baseUrl}/org`))).statusCode).toBe(401);

    for (const target of [{ orgId: 'other-org', teamId }, { orgId, teamId: 'other-team' }]) {
      const path = `/org/organisations/${target.orgId}/teams/${target.teamId}/avatar`;
      expect((await orgRequest('PUT', path, await grantAssertion(handle))).statusCode).toBe(401);
      const boundToWrongTarget = await grantAssertion(handle, `${baseUrl}${path}`, target);
      expect((await orgRequest('PUT', path, boundToWrongTarget)).statusCode).toBe(401);
    }
  });

  it('requires live grant, membership, and manager capability', async () => {
    const request_id = randomUUID();
    const handle = await issueUploadGrant(request_id);
    const db = database.prisma;
    const teamMember = { id: 'avatar-team-member' };
    try {
      await db.teamMember.update({ where: teamMember, data: { status: 'REMOVED' } });
      expect((await orgRequest('PUT', avatarPath, await grantAssertion(handle))).statusCode).toBe(403);
      await db.teamMember.update({ where: teamMember, data: { status: 'ACTIVE', teamRole: 'member' } });
      expect((await issue({ team_avatar_upload: true })).statusCode).toBe(403);
      const lostRole = await orgRequest('PUT', avatarPath, await grantAssertion(handle));
      expect(lostRole.statusCode, lostRole.body).toBe(403);
    } finally {
      await db.teamMember.update({ where: teamMember, data: { status: 'ACTIVE', teamRole: 'admin' } });
    }
    const revoke = await app.inject({
      method: 'POST', url: `${issuePath}/${handle}/revoke?config_url=${encodeURIComponent(configUrl)}`,
      headers: { authorization: auth }, payload: { request_id },
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    const revoked = await orgRequest('PUT', avatarPath, await grantAssertion(handle));
    expect(revoked.statusCode, revoked.body).toBe(401);
    expectJsonError(revoked.json());
  });

  it('keeps byte validation and the interactive subject assertion path', async () => {
    const handle = await issueUploadGrant();
    const bad = await orgRequest('PUT', avatarPath, await grantAssertion(handle), Buffer.from('<svg/>'));
    expect(bad.statusCode, bad.body).toBe(400);
    const oversized = await orgRequest('PUT', avatarPath, await grantAssertion(handle), Buffer.alloc(1024 * 1024 + 1));
    expect(oversized.statusCode, oversized.body).toBe(413);
    const liveSession = await assertion(`${baseUrl}/org`, { assurance_ref: assurance });
    const interactive = await orgRequest('PUT', avatarPath, liveSession);
    expect(interactive.statusCode, interactive.body).toBe(200);
    expect((await orgRequest('DELETE', avatarPath, liveSession)).statusCode).toBe(200);
  });
});
