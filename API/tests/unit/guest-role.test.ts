import { describe, expect, it } from 'vitest';
import type { JWTPayload } from 'jose';

import { validateConfigFields } from '../../src/services/config.service.js';
import {
  productOrgMemberWhere,
  productTeamAuthorityWhere,
  productTeamInviteWhere,
  productTeamMemberWhere,
} from '../../src/services/guest-membership.js';
import { ensureOrgRole } from '../../src/services/organisation.service.base.js';
import {
  GUEST_ROLE,
  domainAllowsGuests,
  resolveDemotedOwnerRole,
  roleHoldsCapability,
} from '../../src/services/role-grants.js';
import { normalizeTeamRole } from '../../src/services/team.service.base.js';
import { normalizeInviteGrantRole } from '../../src/services/team-invite.service.base.js';
import { baseClientConfigPayload } from '../helpers/test-config.js';

/** The fixed `guest` role (role-grants.ts GUEST_ROLE): config rules, writers and visibility. */

const GUEST_VOCABULARY = { org_roles: ['owner', 'admin', 'member', 'guest'], team_roles: ['owner', 'admin', 'member', 'guest'] };

function payload(orgFeatures: Record<string, unknown>): JWTPayload {
  return baseClientConfigPayload({ org_features: { enabled: true, ...orgFeatures } });
}

describe('config: the guest role', () => {
  it('is opted into by naming it in both vocabularies', () => {
    const cfg = validateConfigFields(payload(GUEST_VOCABULARY));
    expect(domainAllowsGuests(cfg)).toBe(true);
    expect(domainAllowsGuests(validateConfigFields(payload({})))).toBe(false);
  });

  it('is refused on one side only', () => {
    expect(() => validateConfigFields(payload({ org_roles: ['owner', 'member', 'guest'] }))).toThrow(/guest/);
    expect(() => validateConfigFields(payload({ team_roles: ['owner', 'member', 'guest'] }))).toThrow(/guest/);
  });

  it('needs member beside it, the role a full team membership lifts a guest to', () => {
    expect(() => validateConfigFields(payload({
      org_roles: ['owner', 'guest'], team_roles: ['owner', 'member', 'guest'],
    }))).toThrow(/member/);
  });

  it('may not hold grants or be member-invitable', () => {
    expect(() => validateConfigFields(payload({
      ...GUEST_VOCABULARY, role_grants: { team: { guest: ['members.manage'] } },
    }))).toThrow(/guest/);
    expect(() => validateConfigFields(payload({
      ...GUEST_VOCABULARY, member_invitable_team_roles: ['guest'],
    }))).toThrow(/member_invitable_team_roles/);
  });
});

describe('guest holds nothing and is written by invitation only', () => {
  it('holds no capability, whatever a table says', () => {
    const table = { org: { guest: ['members.manage'] }, team: { guest: ['members.manage'] } };
    expect(roleHoldsCapability(table, 'org', GUEST_ROLE, 'members.manage')).toBe(false);
    expect(roleHoldsCapability(table, 'team', GUEST_ROLE, 'members.manage')).toBe(false);
  });

  it('is never where a demoted owner lands', () => {
    expect(resolveDemotedOwnerRole({ org_features: { org_roles: ['owner', 'guest', 'member'] } })).toBe('member');
  });

  it('is refused by the org role writer and by every team writer that did not opt in', () => {
    const cfg = validateConfigFields(payload(GUEST_VOCABULARY));
    expect(() => ensureOrgRole(GUEST_ROLE, cfg.org_features!.org_roles)).toThrow();
    expect(() => normalizeTeamRole(GUEST_ROLE, cfg)).toThrow();
    expect(() => normalizeInviteGrantRole(GUEST_ROLE, cfg)).toThrow();
    expect(normalizeInviteGrantRole(GUEST_ROLE, cfg, { allowGuest: true })).toBe(GUEST_ROLE);
    expect(() => normalizeInviteGrantRole(GUEST_ROLE, validateConfigFields(payload({})), { allowGuest: true }))
      .toThrow();
  });
});

describe('guest memberships stay with the product that issued them', () => {
  it('shows a guest row only to its issuing product', () => {
    expect(productTeamMemberWhere('nessie.example')).toEqual({
      OR: [{ teamRole: { not: 'guest' } }, { guestDomain: 'nessie.example' }],
    });
    expect(productOrgMemberWhere('user-1', 'nessie.example')).toEqual({
      OR: [
        { role: { not: 'guest' } },
        { org: { teams: { some: { members: { some: {
          userId: 'user-1', status: 'ACTIVE', teamRole: 'guest', guestDomain: 'nessie.example' } } } } } },
      ],
    });
    expect(productTeamInviteWhere('nessie.example')).toEqual({
      OR: [{ teamRole: { not: 'guest' } }, { issuerDomain: 'nessie.example' }],
    });
  });

  it('admits a team scope through a full membership, an issued guest membership or org authority', () => {
    expect(productTeamAuthorityWhere('user-1', 'nessie.example')).toEqual({
      OR: [
        { members: { some: { userId: 'user-1', status: 'ACTIVE', AND: [
          { OR: [{ teamRole: { not: 'guest' } }, { guestDomain: 'nessie.example' }] }] } } },
        { org: { OR: [{ ownerId: 'user-1' }, { members: { some: { userId: 'user-1', status: 'ACTIVE', role: { in: ['owner', 'admin'] } } } }] } },
      ],
    });
  });
});
