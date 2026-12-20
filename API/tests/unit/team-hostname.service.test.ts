import { describe, expect, it, vi } from 'vitest';

import {
  checkOrgSlugAvailability,
  checkTeamSlugAvailability,
  resolveOrgById,
  resolveOrgHostname,
  resolveTeamById,
  resolveTeamHostname,
} from '../../src/services/team-hostname.service.js';

function makePrisma() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([{ taken: false }]),
    organisation: { findFirst: vi.fn(), findMany: vi.fn() },
    clientDomain: { findUnique: vi.fn().mockResolvedValue(null) },
    billingAppKey: { findMany: vi.fn() },
    team: { findFirst: vi.fn() },
  };
}

describe('resolveTeamHostname', () => {
  it('walks left from the organisation, then finds the team inside it', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' });
    prisma.team.findFirst.mockResolvedValue({ id: 't1', name: 'Design', slug: 'design' });

    const resolved = await resolveTeamHostname(
      { domain: 'api.nessie.works', orgSlug: 'acme', teamSlug: 'design' },
      { prisma },
    );

    expect(resolved).toEqual({
      orgId: 'o1',
      orgName: 'Acme',
      orgSlug: 'acme',
      teamId: 't1',
      teamName: 'Design',
      teamSlug: 'design',
    });
    // The team lookup is scoped by the resolved org, never by slug alone — a
    // team slug is unique only within its organisation.
    expect(prisma.team.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: 'o1', slug: 'design' }) }),
    );
  });

  it('scopes the organisation lookup to the calling client domain', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    await resolveTeamHostname(
      { domain: 'api.nessie.works', orgSlug: 'acme', teamSlug: 'design' },
      { prisma },
    );

    expect(prisma.organisation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { domain: 'api.nessie.works', slug: 'acme', lifecycleStatus: 'ACTIVE' } }),
    );
  });

  it('returns null for an unknown organisation without looking for a team', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    expect(
      await resolveTeamHostname(
        { domain: 'api.nessie.works', orgSlug: 'nope', teamSlug: 'design' },
        { prisma },
      ),
    ).toBeNull();
    expect(prisma.team.findFirst).not.toHaveBeenCalled();
  });

  it('returns null when the organisation exists but the team does not', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' });
    prisma.team.findFirst.mockResolvedValue(null);

    expect(
      await resolveTeamHostname(
        { domain: 'api.nessie.works', orgSlug: 'acme', teamSlug: 'nope' },
        { prisma },
      ),
    ).toBeNull();
  });

  it('accepts the labels case-insensitively, as hostnames are', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' });
    prisma.team.findFirst.mockResolvedValue({ id: 't1', name: 'Design', slug: 'design' });

    await resolveTeamHostname(
      { domain: 'api.nessie.works', orgSlug: 'ACME', teamSlug: 'Design' },
      { prisma },
    );

    expect(prisma.organisation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { domain: 'api.nessie.works', slug: 'acme', lifecycleStatus: 'ACTIVE' } }),
    );
  });
});

describe('slug availability', () => {
  it('checks global organisation occupancy without reading another tenant identity', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: 'acme' }, { prisma }),
    ).toEqual({ available: true, slug: 'acme' });
    expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({ values: ['acme'] }));
    expect(prisma.organisation.findFirst).not.toHaveBeenCalled();
    expect(prisma.clientDomain.findUnique).not.toHaveBeenCalled();
  });

  it('reports a globally occupied organisation label even for an ordinary client', async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValue([{ taken: true }]);

    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: 'acme' }, { prisma }),
    ).toEqual({ available: false, reason: 'taken' });
  });

  it('reports why a label is invalid rather than just refusing it', async () => {
    const prisma = makePrisma();

    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: 'a' }, { prisma }),
    ).toEqual({ available: false, reason: 'too_short' });
    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: 'x--y' }, { prisma }),
    ).toEqual({ available: false, reason: 'double_hyphen' });
    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: '2026' }, { prisma }),
    ).toEqual({ available: false, reason: 'all_digits' });
    expect(
      await checkOrgSlugAvailability({ domain: 'api.nessie.works', slug: 'api' }, { prisma }),
    ).toEqual({ available: false, reason: 'reserved' });
    // An invalid label never reaches the database.
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.organisation.findFirst).not.toHaveBeenCalled();
  });

  it('honours product-declared reserved labels', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    expect(
      await checkOrgSlugAvailability(
        { domain: 'api.nessie.works', slug: 'nessie', reservedLabels: ['nessie'] },
        { prisma },
      ),
    ).toEqual({ available: false, reason: 'reserved' });
  });

  it('scopes team availability to one organisation, not the whole domain', async () => {
    const prisma = makePrisma();
    prisma.team.findFirst.mockResolvedValue(null);

    expect(
      await checkTeamSlugAvailability({ orgId: 'o1', slug: 'design' }, { prisma }),
    ).toEqual({ available: true, slug: 'design' });
    // This scoping is what stops the check being an enumerator of other
    // customers' team names.
    expect(prisma.team.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: 'o1', slug: 'design' }) }),
    );
  });

  it('reports a team label already used inside that organisation', async () => {
    const prisma = makePrisma();
    prisma.team.findFirst.mockResolvedValue({ id: 't1' });

    expect(
      await checkTeamSlugAvailability({ orgId: 'o1', slug: 'design' }, { prisma }),
    ).toEqual({ available: false, reason: 'taken' });
  });
});

describe('resolveOrgHostname', () => {
  it('resolves the tenant label alone, with the branding a landing page needs', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({
      id: 'o1',
      name: 'Acme',
      slug: 'acme',
      iconUrl: 'https://cdn.example.com/acme.png',
    });

    expect(
      await resolveOrgHostname({ domain: 'api.nessie.works', orgSlug: 'acme' }, { prisma }),
    ).toEqual({
      orgId: 'o1',
      orgName: 'Acme',
      orgSlug: 'acme',
      orgIconUrl: 'https://cdn.example.com/acme.png',
    });
  });

  it('returns a null icon rather than omitting it when none is set', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({
      id: 'o1',
      name: 'Acme',
      slug: 'acme',
      iconUrl: null,
    });

    const resolved = await resolveOrgHostname(
      { domain: 'api.nessie.works', orgSlug: 'acme' },
      { prisma },
    );
    expect(resolved?.orgIconUrl).toBeNull();
  });

  it('scopes the lookup to the calling client domain', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    await resolveOrgHostname({ domain: 'api.nessie.works', orgSlug: 'acme' }, { prisma });

    expect(prisma.organisation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { domain: 'api.nessie.works', slug: 'acme', lifecycleStatus: 'ACTIVE' } }),
    );
  });

  it('never touches the team table — a tenant landing page lists no teams', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({
      id: 'o1',
      name: 'Acme',
      slug: 'acme',
      iconUrl: null,
    });

    await resolveOrgHostname({ domain: 'api.nessie.works', orgSlug: 'acme' }, { prisma });

    // A guessable hostname must not become a directory of a customer's
    // internal structure. Teams are shown from the viewer's own membership,
    // after they authenticate, never from the hostname.
    expect(prisma.team.findFirst).not.toHaveBeenCalled();
  });

  it('returns null for an unknown label', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    expect(
      await resolveOrgHostname({ domain: 'api.nessie.works', orgSlug: 'nope' }, { prisma }),
    ).toBeNull();
  });
});

describe('resolving an address from an id', () => {
  it('gives an organisation its own hostname label', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue({
      id: 'o1',
      name: 'Acme',
      slug: 'acme',
      iconUrl: null,
    });

    expect(
      await resolveOrgById({ domain: 'api.nessie.works', orgId: 'o1' }, { prisma }),
    ).toEqual({ orgId: 'o1', orgName: 'Acme', orgSlug: 'acme', orgIconUrl: null });
  });

  it('scopes an organisation id to the calling client domain', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);

    await resolveOrgById({ domain: 'api.nessie.works', orgId: 'o1' }, { prisma });

    expect(prisma.organisation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'o1', domain: 'api.nessie.works', lifecycleStatus: 'ACTIVE' } }),
    );
  });

  it('gives a team both labels only when the organisation resolves back to itself', async () => {
    const prisma = makePrisma();
    prisma.team.findFirst.mockResolvedValue({
      id: 't1',
      name: 'Design',
      slug: 'design',
      org: { id: 'o1', name: 'Acme', slug: 'acme' },
    });
    prisma.organisation.findFirst.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' });

    expect(
      await resolveTeamById({ domain: 'api.nessie.works', teamId: 't1' }, { prisma }),
    ).toEqual({
      teamId: 't1',
      teamName: 'Design',
      teamSlug: 'design',
      orgId: 'o1',
      orgName: 'Acme',
      orgSlug: 'acme',
    });
  });

  it('scopes a team id through its organisation, so it cannot reach another tenant', async () => {
    const prisma = makePrisma();
    prisma.team.findFirst.mockResolvedValue(null);

    await resolveTeamById({ domain: 'api.nessie.works', teamId: 't1' }, { prisma });

    // A bare team id would otherwise be a cross-tenant read: team ids are
    // globally unique, so only the organisation predicate confines it.
    expect(prisma.team.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 't1', lifecycleStatus: 'ACTIVE',
          org: { domain: 'api.nessie.works', lifecycleStatus: 'ACTIVE' } },
      }),
    );
  });

  it('returns null for an unknown id rather than a partial record', async () => {
    const prisma = makePrisma();
    prisma.organisation.findFirst.mockResolvedValue(null);
    prisma.team.findFirst.mockResolvedValue(null);

    expect(
      await resolveOrgById({ domain: 'api.nessie.works', orgId: 'nope' }, { prisma }),
    ).toBeNull();
    expect(
      await resolveTeamById({ domain: 'api.nessie.works', teamId: 'nope' }, { prisma }),
    ).toBeNull();
  });
});
