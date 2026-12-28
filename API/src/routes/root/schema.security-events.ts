import type { EndpointSchema } from './schema.js';

const auth = 'Domain hash for the exact active domain, DOMAIN_SECURITY_EVENTS_ENABLED=true';
const query = { domain: 'registered domain' };
export const securityEventEndpoints: EndpointSchema[] = [
  { method: 'GET', path: '/domain/security-events', auth, query,
    description: 'Oldest 100 unacknowledged security events for this domain',
    response: { data: 'array of {id,orgId?,subjectId?,action,result,category?,ip?,createdAt}. Missing scope is null.' } },
  { method: 'POST', path: '/domain/security-events/acknowledge', auth, query,
    description: 'Remove committed event IDs from this domain’s delivery queue only.',
    body: { ids: '1 to 100 UUIDs' }, response: { acknowledged: 'number newly acknowledged' } },
];

export const securityEventMarkdown = `## Security event delivery
With DOMAIN_SECURITY_EVENTS_ENABLED=true, poll GET /domain/security-events?domain=... with the
domain hash. Store each event ID once and commit it with the audit record before POSTing
{"ids":[...]} to /domain/security-events/acknowledge?domain=... with the same authentication.
Repeating acknowledgement is safe. Delivery is independent of LOG_RETENTION_DAYS.
Failed sign-in and factor checks, completed password resets and factor enrolment, disable and reset
are sent without passwords, codes, email addresses or tokens. No unique active organisation means
orgId and subjectId are null. Keep these records restricted to domain operators.`;
