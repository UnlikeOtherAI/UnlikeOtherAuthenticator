import type { Prisma, PrismaClient } from '@prisma/client';

import { AppError } from '../utils/errors.js';
import { GUEST_ROLE } from './role-grants.js';

/**
 * Guest memberships and guest invitations are visible only to the product that issued the invitation.
 *
 * A guest was admitted to chosen teams by ONE product, for work in that product: the invitation
 * records it (`team_invites.issuer_domain`) and acceptance copies it onto the membership
 * (`team_members.guest_domain`). That product need not own the organisation — one mapped to
 * `all_active_memberships` (product-team-policy.service.ts) serves teams of organisations other
 * products created. Every other product, the organisation's own included, has no grant to show
 * those teams and no product-side guest semantics to honour, so every reader of a person's
 * memberships, same-domain or cross-product, passes these fragments. Full memberships are unaffected.
 *
 * `domain` is the asking product's normalised client domain.
 */
export function productTeamMemberWhere(domain: string): Prisma.TeamMemberWhereInput {
  return { OR: [{ teamRole: { not: GUEST_ROLE } }, { guestDomain: domain }] };
}

/**
 * The org role is `guest` only while every team membership the person holds in that organisation is
 * a guest one, so an org guest counts for the products that issued at least one of them.
 */
export function productOrgMemberWhere(userId: string, domain: string): Prisma.OrgMemberWhereInput {
  return {
    OR: [
      { role: { not: GUEST_ROLE } },
      {
        org: {
          teams: {
            some: {
              members: { some: { userId, status: 'ACTIVE', teamRole: GUEST_ROLE, guestDomain: domain } },
            },
          },
        },
      },
    ],
  };
}

/** A pending guest invitation is offered by the product that issued it, and by no other. */
export function productTeamInviteWhere(domain: string): Prisma.TeamInviteWhereInput {
  return { OR: [{ teamRole: { not: GUEST_ROLE } }, { issuerDomain: domain }] };
}

/**
 * `activeTeamAuthorityWhere` as one product sees it: the caller holds a full membership of the
 * team, a guest membership this product issued, or org authority over it.
 */
export function productTeamAuthorityWhere(userId: string, domain: string): Prisma.TeamWhereInput {
  return {
    OR: [
      { members: { some: { userId, status: 'ACTIVE', AND: [productTeamMemberWhere(domain)] } } },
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

/**
 * An org guest reads a roster only for people the product named, only in a team where this product
 * invited them, and only while that membership is live. Which people it names is the product's
 * decision; the guest cannot ask who else is in the team.
 */
export async function assertNamedGuestRosterRead(
  prisma: Pick<PrismaClient, 'teamMember'>,
  params: { teamId: string; actorUserId: string; domain: string; subjectIds: string[] | undefined },
): Promise<void> {
  const standing = params.subjectIds?.length
    ? await prisma.teamMember.findFirst({
        where: {
          teamId: params.teamId,
          userId: params.actorUserId,
          status: 'ACTIVE',
          teamRole: GUEST_ROLE,
          guestDomain: params.domain,
        },
        select: { id: true },
      })
    : null;
  if (!standing) throw new AppError('FORBIDDEN', 403, 'INSUFFICIENT_ORG_ROLE');
}
