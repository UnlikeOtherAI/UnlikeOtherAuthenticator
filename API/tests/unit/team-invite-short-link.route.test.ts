import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveTeamInviteShortLinkMock = vi.fn();

vi.mock('@unlikeotherai/qr-art', () => ({
  renderSVG: () => '<svg />',
}));

vi.mock('../../src/services/team-invite.service.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/team-invite.service.js')>(
    '../../src/services/team-invite.service.js',
  );
  return {
    ...actual,
    resolveTeamInviteShortLink: (...args: unknown[]) => resolveTeamInviteShortLinkMock(...args),
  };
});

describe('GET /i/:token', () => {
  beforeEach(() => {
    resolveTeamInviteShortLinkMock.mockReset();
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.AUTH_SERVICE_IDENTIFIER = 'uoa-auth-service';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards to the invite landing page with the stored config and redirect URLs', async () => {
    resolveTeamInviteShortLinkMock.mockResolvedValue({
      configUrl: 'https://client.example.com/auth-config',
      redirectUrl: 'https://client.example.com/oauth/callback',
    });

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/i/tok_abc-123' });

    expect(res.statusCode).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.location).toBe(
      '/auth/email/team-invite?token=tok_abc-123' +
        '&config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback',
    );
    expect(resolveTeamInviteShortLinkMock).toHaveBeenCalledWith(
      { token: 'tok_abc-123' },
      expect.anything(),
    );

    await app.close();
  });

  it('leaves out redirect_url when the invitation has none', async () => {
    resolveTeamInviteShortLinkMock.mockResolvedValue({
      configUrl: 'https://client.example.com/auth-config',
      redirectUrl: null,
    });

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/i/tok' });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      '/auth/email/team-invite?token=tok&config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
    );

    await app.close();
  });

  it('renders the unavailable page for a token no invitation owns', async () => {
    resolveTeamInviteShortLinkMock.mockResolvedValue(null);

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/i/unknown' });

    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers.location).toBeUndefined();

    await app.close();
  });
});
