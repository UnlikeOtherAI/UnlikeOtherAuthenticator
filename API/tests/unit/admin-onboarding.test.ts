import { describe, it, expect } from 'vitest';
import { draftSchema } from '../../src/services/admin-onboarding-directory.service.js';

const person = { email: 'operator@example.net', role: 'member' };
const base = { organisation: { id: 'org' }, team: { id: 'team' }, people: [person] };
describe('Onboarding input boundary', () => {
  it('rejects duplicates, unsafe roles, unbound destinations, config overrides and unbounded batches', () => {
    for (const item of [
      { ...base, people: [person, { ...person, email: person.email.toUpperCase() }] },
      { ...base, people: [{ ...person, role: 'owner' }] },
      { ...base, team: { default: true } },
      { ...base, organisation: { name: 'Example', domain: 'example.com', ownerId: 'id' } },
      { ...base, configUrl: 'https://untrusted.example' },
      {
        ...base,
        people: Array.from({ length: 201 }, (_, n) => ({ ...person, email: n + '@example.net' })),
      },
    ])
      expect(draftSchema.safeParse(item).success).toBe(false);
    expect(draftSchema.parse(base)).toEqual(base);
    expect(draftSchema.parse({ ...base, team: { name: 'New team' }, people: [] })).toBeTruthy();
  });
});
