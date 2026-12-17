import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AppError } from '../../utils/errors.js';
import { assertVerifiedDomainMatchesQuery, normalizeDomain } from './domain-context.js';

export const DomainQuerySchema = z
  .object({
    domain: z.string().trim().min(1).transform(normalizeDomain),
    config_url: z.string().trim().min(1),
  })
  .strict();

export const ListQuerySchema = DomainQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
}).strict();

export const TeamMemberStatusQuerySchema = z.enum(['ACTIVE', 'DEACTIVATED', 'REMOVED', 'all']);

export const TeamMembersRosterQuerySchema = ListQuerySchema.extend({
  subject_ids: z.string().min(1).max(10000).transform((value) => value.split(',')).pipe(
    z.array(z.string().trim().min(1).max(256)).min(1).max(100)).optional(),
  direction: z.enum(['forward', 'backward']).optional(),
  status: TeamMemberStatusQuerySchema.optional(),
}).strict();

export const TeamMemberCandidatesQuerySchema = ListQuerySchema.extend({
  direction: z.enum(['forward', 'backward']).optional(),
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().positive().max(50).optional(),
}).strict();

export const TeamPendingInvitationsQuerySchema = ListQuerySchema.extend({
  direction: z.enum(['forward', 'backward']).optional(),
}).strict();

// Gap-fix A Task 2 (design §11.4 "Invited" tab): `?include=invited` on the team detail read only.
// Any value other than the exact literal `"invited"` is ignored (ie. treated the same as absent),
// not rejected — kept a plain string here (rather than z.literal) so unrecognised values don't 400.
export const TeamDetailQuerySchema = DomainQuerySchema.extend({
  include: z.string().trim().optional(),
}).strict();

export const OrgPathSchema = z.object({
  orgId: z.string().trim().min(1),
});

export const TeamPathSchema = z.object({
  orgId: z.string().trim().min(1),
  teamId: z.string().trim().min(1),
});

export const TeamBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  // A DNS label: 2..63. Shape and reserved words are enforced in the service
  // (`@unlikeotherai/slug`), which refuses with a reason rather than coercing.
  slug: z.string().trim().min(2).max(63).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  // Create-only: put the acting user in the team they just made, as its owner.
  // Defaults false so a backend provisioning teams for other people is
  // unaffected. Ignored in backend mode, which has no acting user.
  join_creator: z.boolean().optional(),
});

export const TeamUpdateBodySchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  // A DNS label: 2..63. Shape and reserved words are enforced in the service
  // (`@unlikeotherai/slug`), which refuses with a reason rather than coercing.
  slug: z.string().trim().min(2).max(63).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  // Join policy (design §4.6, Phase 4) — owner/admin only; omitted leaves the current policy
  // unchanged. Validated against the enum at the service layer.
  joinPolicy: z
    .enum(['INVITE_ONLY', 'APPROVED_DOMAIN', 'REQUEST_TO_JOIN', 'OPEN_TO_ORG', 'HIDDEN'])
    .optional(),
  // Team icon (design §11.3, gap-fix A Task 3) — owner/admin only (same PUT authorization);
  // omitted leaves the current icon unchanged, `null` clears it. https-only, ≤2048 chars enforced
  // at the service layer (`normalizeIconUrl`) with a generic error otherwise.
  icon_url: z.string().trim().max(2048).nullable().optional(),
});

export const AddTeamMemberBodySchema = z.object({
  userId: z.string().trim().min(1),
  teamRole: z.string().trim().min(1).optional(),
});

export const ChangeTeamMemberRoleBodySchema = z.object({
  teamRole: z.string().trim().min(1),
});

const TeamInviteeSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().max(120).optional(),
  teamRole: z.string().trim().min(1).optional(),
  // The inviting product's opaque reference for this invitation; a repeat create with it is a no-op.
  clientReference: z.string().trim().min(1).max(200).optional(),
});

// Member-initiated invite (Phase 4 Task 4, design §4.7) — the user-token variant of the bulk-invite
// endpoint above, single invite only (one teammate at a time, matching Slack's "invite people" UX).
export const MemberInviteBodySchema = z.object({
  redirectUrl: z.string().trim().min(1).optional(),
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().max(120).optional(),
  teamRole: z.string().trim().min(1).optional(),
  // The inviting product's opaque reference for this invitation (1-200 characters; blank is none).
  clientReference: z.string().trim().max(200).optional(),
});

// Team invite links (Phase 5, design §4.7) — create body. `roleToAssign`/`maxUses`/`expiresInDays`
// are all optional; the service layer clamps/validates them (member|admin only, max 400 uses, max
// 30-day expiry).
export const InviteLinkCreateBodySchema = z.object({
  roleToAssign: z.string().trim().min(1).optional(),
  maxUses: z.number().int().positive().optional(),
  expiresInDays: z.number().int().positive().optional(),
});

export const BulkInviteBodySchema = z.object({
  redirectUrl: z.string().trim().min(1).optional(),
  invitedBy: z
    .object({
      userId: z.string().trim().min(1).optional(),
      name: z.string().trim().max(120).optional(),
      email: z.string().trim().toLowerCase().email().optional(),
    })
    .optional(),
  invites: z
    .array(TeamInviteeSchema)
    .min(1)
    .max(200)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i += 1) {
        const email = items[i].email;
        if (seen.has(email)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Duplicate invite email',
            path: [i, 'email'],
          });
        }
        seen.add(email);
      }
    }),
});

export type RequestWithClaims = FastifyRequest & {
  accessTokenClaims?: {
    userId: string;
  };
};

export function parseDomainContext(request: FastifyRequest) {
  const parsed = DomainQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);

  return parsed;
}

// preValidation runs before the handler's own strict query parse, so this hook
// must tolerate route-specific keys (limit, cursor, include) that the strict
// DomainQuerySchema would reject — brief §24.11 documents `?limit=&cursor=` on
// every list endpoint. Validate only the shared domain context here; each
// handler still strict-parses its full query schema.
const DomainContextHookSchema = DomainQuerySchema.passthrough();

export async function parseDomainContextHook(request: FastifyRequest): Promise<void> {
  const parsed = DomainContextHookSchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
}

export function parseDomainFromRequest(request: FastifyRequest): string {
  const parsed = DomainQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed.domain;
}

export function parseLimitCursor(request: FastifyRequest) {
  const parsed = ListQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed;
}

export function parseTeamMembersRosterQuery(request: FastifyRequest) {
  const parsed = TeamMembersRosterQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed;
}

export function parseTeamMemberCandidatesQuery(request: FastifyRequest) {
  const parsed = TeamMemberCandidatesQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed;
}

export function parseTeamPendingInvitationsQuery(request: FastifyRequest) {
  const parsed = TeamPendingInvitationsQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed;
}

export function parseTeamDetailQuery(request: FastifyRequest) {
  const parsed = TeamDetailQuerySchema.parse(request.query);
  assertVerifiedDomainMatchesQuery(request, parsed.domain);
  return parsed;
}

export function getActorUserId(request: RequestWithClaims): string {
  const userId = request.accessTokenClaims?.userId;
  if (!userId) {
    throw new AppError('UNAUTHORIZED', 401, 'MISSING_ACCESS_TOKEN');
  }

  return userId;
}

// Caller resolution, actor provenance and the verified-config accessor have exactly one definition
// each; re-exported so team routes and organisation routes cannot drift apart on what "who is
// calling" or "this domain's config" means.
export {
  getActorProvenance,
  orgCaller,
  requireVerifiedConfig,
  tenantUserId,
} from './organisation-route.shared.js';

export function getOrgIdFromParams(params: unknown): string {
  const parsed = OrgPathSchema.parse(params ?? {});
  return parsed.orgId;
}

export function getTeamIdFromParams(params: unknown): string {
  const parsed = TeamPathSchema.parse(params ?? {});
  return parsed.teamId;
}

export function getMemberUserIdFromParams(params: unknown): string {
  const parsed = z.object({ userId: z.string().trim().min(1) }).parse(params ?? {});
  return parsed.userId;
}

export function getInviteIdFromParams(params: unknown): string {
  const parsed = z.object({ inviteId: z.string().trim().min(1) }).parse(params ?? {});
  return parsed.inviteId;
}

export function getLinkIdFromParams(params: unknown): string {
  const parsed = z.object({ linkId: z.string().trim().min(1) }).parse(params ?? {});
  return parsed.linkId;
}

export function keyCreateTeamRateLimit(request: FastifyRequest) {
  const domain = parseDomainFromRequest(request);
  const orgId = getOrgIdFromParams(request.params);
  return `org:create-team:${domain}:${orgId}`;
}

export function keyInviteTeamRateLimit(request: FastifyRequest) {
  const domain = parseDomainFromRequest(request);
  const orgId = getOrgIdFromParams(request.params);
  const teamId = getTeamIdFromParams(request.params);
  return `org:invite-team:${domain}:${orgId}:${teamId}`;
}

export function keyInviteLinkRateLimit(request: FastifyRequest) {
  const domain = parseDomainFromRequest(request);
  const orgId = getOrgIdFromParams(request.params);
  const teamId = getTeamIdFromParams(request.params);
  return `org:invite-link:${domain}:${orgId}:${teamId}`;
}
