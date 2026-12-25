import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizeOrganisationBilling } from '../../src/services/billing-organisation-authority.service.js';

const mocks = vi.hoisted(() => ({
  verifyBillingActor: vi.fn(),
  resolveBillingFundingViewer: vi.fn(),
}));

vi.mock('../../src/services/billing-actor.service.js', () => ({
  verifyBillingActor: mocks.verifyBillingActor,
}));
vi.mock('../../src/services/billing-funding-viewer.service.js', () => ({
  resolveBillingFundingViewer: mocks.resolveBillingFundingViewer,
}));

const context = {
  request: { product: 'nessie', organisationId: 'org_1', teamId: 'team_1', userId: 'usr_1' },
  credential: { service: { id: 'svc_1', identifier: 'nessie', name: 'Nessie' } },
  actorToken: 'token',
  endpoint: '/billing/v1/organisation/access' as const,
};

const prisma = {
  user: { findFirst: vi.fn().mockResolvedValue({ id: 'usr_1' }) },
};

beforeEach(() => {
  vi.clearAllMocks();
  prisma.user.findFirst.mockResolvedValue({ id: 'usr_1' });
  mocks.resolveBillingFundingViewer.mockResolvedValue({
    userId: 'usr_1',
    displayName: 'Ada',
    organisationId: 'org_1',
    teamId: 'team_1',
    organisationRole: 'owner',
    teamRole: 'owner',
    billingManager: true,
  });
});

describe('authorizeOrganisationBilling agent_grant scope', () => {
  it('strips billingManager for agent_grant actors so manager_reason is never disclosed to paired programs', async () => {
    mocks.verifyBillingActor.mockResolvedValue({
      sub: 'usr_1',
      tv: 4,
      agent_grant: '11111111-1111-4111-8111-111111111111',
    });
    const viewer = await authorizeOrganisationBilling(context as never, prisma as never);
    expect(viewer.billingManager).toBe(false);
    expect(viewer.organisationRole).toBe('owner');
  });

  it('preserves billingManager for human session assurance actors', async () => {
    mocks.verifyBillingActor.mockResolvedValue({
      sub: 'usr_1',
      tv: 4,
      assurance_ref: 'a'.repeat(40),
    });
    const viewer = await authorizeOrganisationBilling(context as never, prisma as never);
    expect(viewer.billingManager).toBe(true);
  });
});
