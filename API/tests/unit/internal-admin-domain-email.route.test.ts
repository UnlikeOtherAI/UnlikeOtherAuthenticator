import fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDomainEmailConfig: vi.fn(),
  upsertDomainEmailConfig: vi.fn(),
  registerDomainEmailSender: vi.fn(),
  refreshDomainEmailStatus: vi.fn(),
  setDomainEmailEnabled: vi.fn(),
  deleteDomainEmailConfig: vi.fn(),
}));

vi.mock('../../src/middleware/admin-superuser.js', () => ({
  requireAdminSuperuser: async () => undefined,
}));

vi.mock('../../src/services/domain-email-config.service.js', () => mocks);

import { registerErrorHandler } from '../../src/middleware/error-handler.js';
import { registerInternalAdminDomainEmailRoutes } from '../../src/routes/internal/admin/domain-email.js';

describe('internal admin domain-email routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.upsertDomainEmailConfig.mockResolvedValue({
      domain: 'client.example.com',
      mailingDomain: 'mail.client.example.com',
      fromAddress: 'noreply@mail.client.example.com',
      fromName: 'Ondřej — UnlikeOtherAI',
      replyToDefault: null,
    });
  });

  async function buildTestApp() {
    const app = fastify({ logger: false });
    registerErrorHandler(app);
    registerInternalAdminDomainEmailRoutes(app);
    return app;
  }

  it('accepts Czech diacritics in fromName and blank replyToDefault from Admin UI', async () => {
    const app = await buildTestApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/internal/admin/domains/client.example.com/email',
        payload: {
          mailingDomain: 'mail.client.example.com',
          fromAddress: 'noreply@mail.client.example.com',
          fromName: 'Ondřej — UnlikeOtherAI',
          replyToDefault: '',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(mocks.upsertDomainEmailConfig).toHaveBeenCalledWith('client.example.com', {
        mailingDomain: 'mail.client.example.com',
        fromAddress: 'noreply@mail.client.example.com',
        fromName: 'Ondřej — UnlikeOtherAI',
        replyToDefault: undefined,
      });
    } finally {
      await app.close();
    }
  });

  it('rejects control/bidi characters in fromName and invalid non-empty replyToDefault', async () => {
    const app = await buildTestApp();
    try {
      const badName = await app.inject({
        method: 'PUT',
        url: '/internal/admin/domains/client.example.com/email',
        payload: {
          mailingDomain: 'mail.client.example.com',
          fromAddress: 'noreply@mail.client.example.com',
          fromName: 'Ondřej\u202EAdmin',
        },
      });
      expect(badName.statusCode).toBe(400);

      const badReplyTo = await app.inject({
        method: 'PUT',
        url: '/internal/admin/domains/client.example.com/email',
        payload: {
          mailingDomain: 'mail.client.example.com',
          fromAddress: 'noreply@mail.client.example.com',
          replyToDefault: 'not-an-email',
        },
      });
      expect(badReplyTo.statusCode).toBe(400);
      expect(mocks.upsertDomainEmailConfig).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
