import type { EndpointSchema } from './schema.js';

const path = '/org/organisations/:orgId/two-factor';
const auth = 'Domain hash and one-use X-UOA-Subject-Assertion for an active organisation owner/admin';
const query = { domain: 'registered domain', config_url: 'verified config with 2fa_enabled and jwks_url' };
export const orgFactorEndpoints: EndpointSchema[] = [
  { method: 'GET', path, auth, query, description: 'Read organisation and domain 2FA requirement',
    response: { required: 'boolean', enforcedByService: 'boolean' } },
  { method: 'PATCH', path, auth, query, description: 'Set required or optional organisation 2FA. A domain requirement takes precedence.',
    body: { required: 'boolean' }, response: { before: 'previous policy or null', after: 'REQUIRED or OPTIONAL', required: 'boolean' } },
  { method: 'POST', path: path + '/reset/:userId', auth, query,
    description: 'Reset an active colleague’s authenticator and revoke sessions. Excludes self, owners, superusers and shared accounts.',
    response: { before: 'previously enrolled', after: 'false', reset: 'true', reenrollmentRequired: 'true' } },
];

export const orgFactorMarkdown = `## Organisation two-factor administration
GET /org/organisations/:orgId/two-factor returns required and enforcedByService.
PATCH the same path with {"required":true} or {"required":false}. A service requirement cannot be lowered.
POST /org/organisations/:orgId/two-factor/reset/:userId clears a colleague's enrolment, revokes sessions
and requires setup before signing in again. Self, owner, superuser and shared identity resets are refused.
Use the domain hash, domain and config_url with signed 2fa_enabled and jwks_url. Supply a fresh
RS256 X-UOA-Subject-Assertion with the actor, current tv, active org and team, unique jti and maximum
60-second life. Its aud is the public origin plus the two-factor path and /read, /required, /optional
or /reset/:userId respectively. A domain credential alone is insufficient. Writes return before and after.`;
