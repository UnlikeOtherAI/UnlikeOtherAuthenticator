import { z } from 'zod';
import { createApiClient } from '../../services/api-client';

export type Choice = { id: string; name: string; detail: string; domain?: string };
export type Kind = 'organisation' | 'team' | 'service' | 'owner';
export type Person = { email: string; role: 'member' | 'admin'; orgRole?: 'member' | 'admin' };
export type Row = Person & {
  name: string | null;
  existingOrgRole?: string | null;
  action: 'add' | 'invite' | 'skip' | 'blocked' | 'resend';
  reason: string;
  warning: string | null;
};
export type Review = { revision: string; domain: string; rows: Row[]; ownerEmail: string | null };
export type Target = { orgId: string; teamId: string; added: number; invitations: number };
export type Result = { target: Target; failed: string[]; unconfirmed?: boolean };
export type Form = {
  start?: 'User' | 'Team' | 'Organisation';
  org?: Choice;
  team?: Choice;
  owner?: Choice;
  service?: Choice;
  newOrg: boolean;
  orgName: string;
  newTeam: boolean;
  teamName: string;
  description: string;
  people: Person[];
  addresses: string;
};
export const empty: Form = {
  newOrg: false,
  orgName: '',
  newTeam: false,
  teamName: '',
  description: '',
  people: [],
  addresses: '',
};
export type Edit = (changes: Partial<Form>) => void;
export function targetLabel(f: Form) {
  const org = f.newOrg ? f.orgName : f.org?.name;
  return [
    f.newTeam ? f.teamName : f.newOrg ? org : f.team?.name,
    org,
    f.newOrg ? f.service?.id : f.org?.domain,
  ].join(' · ');
}
export function targetError(f: Form) {
  if (f.newOrg) {
    if (!f.orgName.trim()) return 'Enter an organisation name.';
    if (!f.service) return 'Choose a website service.';
    if (!f.owner) return 'Choose an existing account as the owner.';
  } else if (!f.org) return 'Choose an organisation or create a new one.';
  if (f.newTeam && !f.teamName.trim()) return 'Enter a team name.';
  if (!f.newOrg && !f.newTeam && !f.team) return 'Choose a team or create a new one.';
}
export function peopleFrom(f: Form) {
  const people = [...f.people];
  const invalid: string[] = [];
  let duplicates = 0;
  for (const email of f.addresses
    .trim()
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter(Boolean)) {
    if (!z.email().max(254).safeParse(email).success) invalid.push(email);
    else if (people.some((p) => p.email === email)) duplicates++;
    else if (people.length < 200) people.push({ email, role: 'member', orgRole: 'member' });
    else invalid.push(email);
  }
  return { people, addresses: invalid.join('\n'), duplicates };
}
export function requestFor(f: Form) {
  return {
    organisation: f.newOrg
      ? { name: f.orgName.trim(), domain: f.service?.id, ownerId: f.owner?.id }
      : { id: f.org?.id },
    team: f.newTeam
      ? { name: f.teamName.trim(), description: f.description.trim() }
      : f.newOrg
        ? { default: true }
        : { id: f.team?.id },
    people: f.people,
  };
}
const api = createApiClient();
const path = '/internal/admin/onboarding/';
export const onboarding = {
  search: (
    body: { kind: Kind; term: string; orgId?: string; domain?: string },
    signal: AbortSignal,
  ) => api.post<{ total: number; items: Choice[] }>(path + 'search', body, { signal }),
  review: (f: Form) => api.post<Review>(path + 'review', requestFor(f)),
  apply: (f: Form, revision: string, requestId: string, confirmAdmins: boolean) =>
    api.post<Result>(path + 'apply', { draft: requestFor(f), revision, requestId, confirmAdmins }),
  status: (requestId: string) =>
    api.post<{ committed: boolean; target: Target | null }>(path + 'status', { requestId }),
};
