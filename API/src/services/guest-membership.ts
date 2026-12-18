import type { Prisma } from '@prisma/client';

import { GUEST_ROLE } from './role-grants.js';

/**
 * Guest memberships are visible only to the product domain that owns the organisation.
 *
 * A product mapped to `all_active_memberships` (product-team-policy.service.ts) reads every ACTIVE
 * membership a person holds, whichever product's organisation it is in. A guest was admitted to
 * chosen teams of ONE product's organisation, by that product, for work in that product: another
 * product has no grant to show those teams, and no product-side guest semantics to honour. These
 * fragments keep every cross-product reader to full memberships, while a reader running for the
 * owning domain (`domain`) still sees the guest rows.
 */
export function crossProductOrgMemberWhere(domain: string): Prisma.OrgMemberWhereInput {
  return { OR: [{ role: { not: GUEST_ROLE } }, { org: { domain } }] };
}

export function crossProductTeamMemberWhere(domain: string): Prisma.TeamMemberWhereInput {
  return { OR: [{ teamRole: { not: GUEST_ROLE } }, { team: { org: { domain } } }] };
}

/**
 * `activeTeamAuthorityWhere` for a reader that may cross product domains: the caller must hold a
 * full membership of the team, or be an org manager, unless the team belongs to `domain`.
 */
export function crossProductTeamAuthorityWhere(userId: string, domain: string): Prisma.TeamWhereInput {
  return {
    OR: [
      { org: { domain } },
      { members: { some: { userId, status: 'ACTIVE', teamRole: { not: GUEST_ROLE } } } },
      {
        org: {
          OR: [
            { ownerId: userId },
            { members: { some: { userId, status: 'ACTIVE', role: { in: ['owner', 'admin'] } } } },
          ],
        },
      },
    ],
  };
}
