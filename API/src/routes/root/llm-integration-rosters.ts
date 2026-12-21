export const llmRostersMarkdown = `### 4.7c Member rosters and team-add candidates

Use the roster endpoints for a members page; do not build a local copy of UOA
identity or membership data.

- \`GET /org/organisations/:orgId/members\` is the organisation roster.
- \`GET /org/organisations/:orgId/teams/:teamId/members\` is the team roster.

Both accept \`status=ACTIVE|DEACTIVATED|REMOVED|all\` (default \`ACTIVE\`),
\`limit\` (maximum 200), \`direction=forward|backward\` (default \`forward\`),
and an **opaque** \`cursor\`. They return this common envelope:

\`\`\`json
{
  "data": [{
    "subject": "uoa_user_…",
    "role": "member",
    "status": "ACTIVE",
    "identity": { "displayName": "Ada Lovelace", "avatarImageUrl": "…" }
  }],
  "total": 42,
  "meta": {
    "hasMore": true,
    "nextCursor": "opaque…",
    "prevCursor": null
  },
  "permissions": {
    "addMember": false,
    "changeMemberRole": false,
    "removeMember": false,
    "orgRoleOptions": []
  }
}
\`\`\`

Treat \`subject\` as the stable UOA user reference. \`userId\` remains as a
legacy alias. Render \`identity.displayName\` and \`identity.avatarImageUrl\`;
do not infer a person from a role. \`identity.email\` is deliberately absent
unless the caller holds \`members.manage\` at the applicable scope. Backend mode
(no \`X-UOA-Access-Token\`) remains the tenant authority and receives the same
full verdicts and email visibility as existing mutation routes.

Use \`meta.nextCursor\` with \`direction=forward\` and \`meta.prevCursor\` with
\`direction=backward\`; never decode, construct, or persist cursor internals.
\`next_cursor\` is retained only as a compatibility alias for \`meta.nextCursor\`.

The \`permissions\` object reports individual action verdicts rather than an
overbroad \`isManager\` flag. Respect the relevant action key when deciding
whether to show a control; UOA still reauthorizes the eventual mutation.
For the organisation roster, \`orgRoleOptions\` is the verified config's complete
assignable organisation-role vocabulary, excluding \`owner\`, and is non-empty
only when \`changeMemberRole\` is true. Use it for the role picker; ownership
transfer has a separate route and must never be presented as a role option.

To power a debounced Add member picker, call
\`GET /org/organisations/:orgId/teams/:teamId/members/candidates?q=…\`.
\`q\` is required, limited to 100 characters, and matched server-side against
ACTIVE members of that organisation only. Results are cursor-paged with the
same meta contract, capped at 50 per page, and exclude users who are already
ACTIVE members of the target team. The endpoint itself
requires \`members.manage\`; it returns no invitation feed and does not search a
domain-wide user directory.

When an organisation manager opens a member, call
\`GET /org/organisations/:orgId/members/:userId/teams\`. Its rows are the
editable team memberships for that exact person, and \`hasAccess\` is the
live membership state. The feed contains only teams
where the caller currently holds \`members.manage\`; do not infer access to, or
attempt to change, a team omitted from it. Add or remove a selected team
through that exact team's existing member endpoints, which re-authorize each
write. Role changes use \`PUT .../teams/:teamId/members/:userId\` with
\`{ "teamRole": "admin" }\`; adding a member uses \`POST .../members\` with
\`{ "userId": "uoa_user_…", "teamRole": "member" }\`. These request fields
are camelCase; the returned roster's \`role\` is a display field.

For the Pending invitations tab, use
\`GET /org/organisations/:orgId/member-invitations\`. This is a separate,
actionable \`TeamInvite\` feed, not
\`GET /org/organisations/:orgId/invitations?approval=pending\` (the owner-only
approval work queue). Every invitation row contains its explicit target team.
The feed is cursor-paged with the same \`meta\` envelope and returns only teams
where the caller currently holds \`members.manage\`.
For a team Members page, use the same contract at
\`GET /org/organisations/:orgId/teams/:teamId/member-invitations\`.

Before creating an organisation-level invitation, obtain the explicit target
team from \`GET /org/organisations/:orgId/member-invitation-targets\`; it has
the same cursor envelope and only includes teams the caller can manage. Submit
the selected id to the existing exact-team invitation endpoint. Do not reuse a
product session's active team as a silent target.

Invitation history (\`GET .../teams/:teamId/invitations\`), invitation detail
(\`GET .../invitations/:inviteId\`) and resend
(\`POST .../invitations/:inviteId/resend\`) require a current
\`members.manage\` grant in that exact target team. Present either the user's
access token or a fresh \`X-UOA-Subject-Assertion\`; its session team supplies
provenance and does not silently narrow the target. A present but invalid,
blank or ambiguous credential fails closed. Omitting both credentials selects
backend mode only with \`backend_org_management=true\` and only for an
organisation created on the verified product domain. Resending still refuses
revoked, accepted, declined, denied or unapproved invitations. For member-initiated
\`POST .../teams/:teamId/invitations\`, managers replace an existing actionable invite for the same
email; non-manager members may only replace their own pending-approval invite for the same role and
otherwise receive the generic \`{ "status": "ok" }\` without modifying the existing invite.

Organisation roster permissions also include \`transferOwnership\`: true only for the ACTIVE
canonical owner (or an explicitly authorized backend). Owner and Admin have the same default
management capabilities, including changing non-owner org roles. Do not offer Owner in an
ordinary role picker, and do not offer removal, deactivation or demotion for an owner row.
Use \`POST /org/organisations/:orgId/transfer-ownership\` for handover to another ACTIVE member;
it atomically changes the canonical owner, promotes the recipient and demotes the outgoing owner.

### 4.7d Guests

A guest is an external person admitted to chosen teams of one organisation and to nothing else
in it. Opt in by naming \`guest\` in BOTH \`org_features.org_roles\` and \`team_roles\` (and keep
\`member\` in \`org_roles\`); it may not appear in \`role_grants\` or
\`member_invitable_team_roles\`.

- **Inviting.** Only a \`members.manage\` holder, only through the single, named
  \`POST /org/organisations/:orgId/teams/:teamId/invitations\` with \`teamRole: "guest"\`. Pass a
  \`clientReference\` of your own to recognise the membership later; a repeat create with the
  same reference is a safe no-op. Bulk invitations, invite links, role editors, add-member calls,
  access requests and automatic joins never grant \`guest\`.
- **Standing.** Accepting gives a new organisation member the org role \`guest\`. An existing
  member keeps their org role and is a guest only in that team. Any full team membership —
  a full invitation, a role change, an invite link — lifts an org guest to \`member\`.
- **Reach.** A guest holds no capability at any scope. An org guest is refused by every
  \`/org/organisations/:orgId\` route (rosters, team lists, self-join) except the two named reads
  below, may not invite others,
  and is hidden from every product on another domain, including \`all_active_memberships\` ones.
- **Recognising the standing.** In \`GET /org/me\`, a guest team's \`team_directory[]\` entry has
  \`role: "guest"\` and \`guestInvitation: { inviteId, clientReference }\` — the newest invitation
  the person accepted into that team. \`inviteId\` changes whenever the standing does, so apply
  your product-side setup once per \`inviteId\`.
- **Rosters.** Guests are listed in the team roster with \`role: "guest"\`. What a guest may see
  inside your product is your product's decision, made on that role; never treat it as \`member\`.
- **Names for a guest.** To show a guest the people your product already lets them see, call
  \`GET /org/organisations/:orgId/teams/:teamId/members?subject_ids=...\` with the guest's own
  user credential. It answers for the team you invited them to, returns the named people without
  email or telephone number, and counts only them. Without \`subject_ids\` it is a 403.
  \`GET .../teams/:teamId/people/:userId/avatar\` answers the same guest with one picture. Do not use
  backend mode for this: it is a 404 for an organisation another product created.
`;
