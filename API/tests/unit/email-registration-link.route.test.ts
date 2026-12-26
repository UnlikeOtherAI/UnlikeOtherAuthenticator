import { authenticationFixtureDb } from '../helpers/authentication-fixture.js';

const routeDb = vi.hoisted(() => ({ current: undefined as ReturnType<typeof authenticationFixtureDb> | undefined }));
vi.mock('../../src/db/prisma.js', () => ({
  getPrisma: () => routeDb.current, getAdminPrisma: () => routeDb.current,
  connectPrisma: async () => {}, disconnectPrisma: async () => {},
}));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOGIN_SESSION_AUDIENCE } from '../../src/config/constants.js';
import type { ClientConfig } from '../../src/services/config.service.js';
import { AppError } from '../../src/utils/errors.js';
import { testUiTheme } from '../helpers/test-config.js';

const validateRegistrationEmailLandingTokenMock = vi.fn();
const renderAuthEntrypointHtmlMock = vi.fn();
const finalizeAuthenticatedUserMock = vi.fn();
const verifyEmailTokenMock = vi.fn();
const getTeamInviteLandingDataMock = vi.fn();
// Gap-fix B Task 1 (design §4.3): magic-link → chooser wiring.
const buildSessionChoicesMock = vi.fn();
const signLoginSessionMock = vi.fn();
const resolveProductTeamBeforeTwoFaMock = vi.fn();

let currentConfig: ClientConfig | null = null;
const PKCE_QUERY =
  '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&code_challenge_method=S256';

vi.mock('@unlikeotherai/qr-art', () => ({
  renderSVG: () => '<svg />',
}));

vi.mock('../../src/middleware/config-verifier.js', () => ({
  configVerifier: async (request: {
    query?: { config_url?: string };
    configUrl?: string;
    config?: ClientConfig;
  }): Promise<void> => {
    request.configUrl = request.query?.config_url;
    request.config = currentConfig ?? undefined;
  },
}));

vi.mock('../../src/services/auth-registration-email-link.service.js', () => ({
  validateRegistrationEmailLandingToken: (...args: unknown[]) =>
    validateRegistrationEmailLandingTokenMock(...args),
}));

vi.mock('../../src/services/access-request-flow.service.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/services/access-request-flow.service.js')
  >('../../src/services/access-request-flow.service.js');

  return {
    ...actual,
    finalizeAuthenticatedUser: (...args: unknown[]) => finalizeAuthenticatedUserMock(...args),
  };
});

vi.mock('../../src/services/auth-verify-email.service.js', () => ({
  verifyEmailToken: (...args: unknown[]) => verifyEmailTokenMock(...args),
}));

vi.mock('../../src/services/team-invite.service.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/team-invite.service.js')>(
    '../../src/services/team-invite.service.js',
  );
  return {
    ...actual,
    getTeamInviteLandingData: (...args: unknown[]) => getTeamInviteLandingDataMock(...args),
  };
});

vi.mock('../../src/services/login-session.service.js', () => ({
  signLoginSession: (...args: unknown[]) => signLoginSessionMock(...args),
}));

vi.mock('../../src/services/required-team-placement.service.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/services/required-team-placement.service.js')
  >('../../src/services/required-team-placement.service.js');
  return {
    ...actual,
    resolveProductTeamBeforeTwoFa: (...args: unknown[]) =>
      resolveProductTeamBeforeTwoFaMock(...args),
  };
});

vi.mock('../../src/services/first-login.service.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/first-login.service.js')>(
    '../../src/services/first-login.service.js',
  );
  return {
    ...actual,
    buildSessionChoices: (...args: unknown[]) => buildSessionChoicesMock(...args),
  };
});

vi.mock('../../src/services/auth-ui.service.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/auth-ui.service.js')>(
    '../../src/services/auth-ui.service.js',
  );

  return {
    ...actual,
    renderAuthEntrypointHtml: (...args: unknown[]) => renderAuthEntrypointHtmlMock(...args),
  };
});

function baseConfig(overrides?: Partial<ClientConfig>): ClientConfig {
  return {
    domain: 'client.example.com',
    redirect_urls: ['https://client.example.com/oauth/callback'],
    enabled_auth_methods: ['email_password'],
    ui_theme: testUiTheme(),
    language_config: 'en',
    user_scope: 'global',
    allow_registration: true,
    registration_mode: 'password_required',
    '2fa_enabled': false,
    debug_enabled: false,
    access_requests: { enabled: false, notify_org_roles: ['owner', 'admin'] },
    org_features: {
      enabled: false,
      groups_enabled: false,
      user_needs_team: false,
      auto_create_personal_org_on_first_login: false,
      allow_user_create_org: false,
      pending_invites_block_auto_create: true,
      max_teams_per_org: 100,
      max_groups_per_org: 20,
      max_members_per_org: 1000,
      max_members_per_team: 200,
      max_members_per_group: 500,
      max_team_memberships_per_user: 50,
      org_roles: ['owner', 'admin', 'member'],
      max_flags_per_app: 100,
      scim_override_retention: 'retain',
      global_missing_flag_default: 'disabled',
    },
    session: {
      remember_me_enabled: true,
      remember_me_default: true,
      short_refresh_token_ttl_hours: 1,
      long_refresh_token_ttl_days: 30,
    },
    ...overrides,
  };
}

describe('GET /auth/email/link', () => {
  beforeEach(() => {
    routeDb.current = authenticationFixtureDb();
    process.env.DATABASE_URL = 'postgres://uoa-auth-route-fixture.invalid/db';
    currentConfig = baseConfig();
    validateRegistrationEmailLandingTokenMock.mockReset();
    renderAuthEntrypointHtmlMock.mockReset();
    finalizeAuthenticatedUserMock.mockReset();
    verifyEmailTokenMock.mockReset();
    getTeamInviteLandingDataMock.mockReset();
    buildSessionChoicesMock.mockReset();
    signLoginSessionMock.mockReset();
    resolveProductTeamBeforeTwoFaMock.mockReset().mockResolvedValue(null);
    renderAuthEntrypointHtmlMock.mockResolvedValue('<html>login</html>');
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.AUTH_SERVICE_IDENTIFIER = 'uoa-auth-service';
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    vi.restoreAllMocks();
  });

  it('renders the login screen instead of an auth error when a one-time email link is already used', async () => {
    validateRegistrationEmailLandingTokenMock.mockRejectedValue(
      new AppError('BAD_REQUEST', 400, 'TOKEN_ALREADY_USED'),
    );

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback' +
        '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ' +
        '&code_challenge_method=S256' +
        '&token=already-used-token',
      headers: { accept: 'text/html' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe('<html>login</html>');
    expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUrl:
          '/auth?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback' +
          '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ' +
          '&code_challenge_method=S256',
      }),
    );

    await app.close();
  });

  it('renders an explicit expired page for an expired invitation token', async () => {
    validateRegistrationEmailLandingTokenMock.mockRejectedValue(
      new AppError('BAD_REQUEST', 400, 'INVITE_EXPIRED'),
    );

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&token=expired-invite-token',
      headers: { accept: 'text/html' },
      remoteAddress: '203.0.113.99',
    });

    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('This invitation has expired');
    expect(res.body).not.toContain('can’t be used');
    expect(renderAuthEntrypointHtmlMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('renders the login screen instead of an auth error when the email link has no PKCE challenge', async () => {
    validateRegistrationEmailLandingTokenMock.mockResolvedValue('LOGIN_LINK');
    // A plain login link carries no invitation, so the lookup refuses it.
    getTeamInviteLandingDataMock.mockRejectedValue(new AppError('BAD_REQUEST', 400));

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback' +
        '&token=missing-pkce-token',
      headers: { accept: 'text/html' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe('<html>login</html>');
    expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUrl:
          '/auth?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback',
      }),
    );
    expect(verifyEmailTokenMock).not.toHaveBeenCalled();
    expect(finalizeAuthenticatedUserMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('renders the locked-email invite account screen when an invitation has no PKCE challenge', async () => {
    validateRegistrationEmailLandingTokenMock.mockResolvedValue('VERIFY_EMAIL_SET_PASSWORD');
    getTeamInviteLandingDataMock.mockResolvedValue({
      tokenType: 'VERIFY_EMAIL_SET_PASSWORD',
      email: 'invitee@example.com',
      teamName: 'Hugo',
      organisationName: 'Hugo_org',
    });

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&token=invite-token-without-pkce',
      headers: { accept: 'text/html' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('<html>login</html>');
    expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUrl:
          '/auth?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&invite_token=invite-token-without-pkce&invite_email=invitee%40example.com',
      }),
    );
    expect(verifyEmailTokenMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('carries the inviter-given name to the invite account screen so it can be pre-filled', async () => {
    validateRegistrationEmailLandingTokenMock.mockResolvedValue('VERIFY_EMAIL_SET_PASSWORD');
    getTeamInviteLandingDataMock.mockResolvedValue({
      tokenType: 'VERIFY_EMAIL_SET_PASSWORD',
      email: 'invitee@example.com',
      inviteName: 'Ada Lovelace',
      teamName: 'Hugo',
      organisationName: 'Hugo_org',
    });

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&token=invite-token-without-pkce',
      headers: { accept: 'text/html' },
      // Its own address, so this request does not spend the shared per-IP token-consume budget.
      remoteAddress: '203.0.113.12',
    });

    expect(res.statusCode).toBe(200);
    expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUrl:
          '/auth?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&invite_token=invite-token-without-pkce&invite_email=invitee%40example.com' +
          '&invite_name=Ada+Lovelace',
      }),
    );

    await app.close();
  });

  it('renders a read-only POST confirmation page on GET and accepts via POST for an existing account without PKCE', async () => {
    validateRegistrationEmailLandingTokenMock.mockResolvedValue('LOGIN_LINK');
    getTeamInviteLandingDataMock.mockResolvedValue({
      tokenType: 'LOGIN_LINK',
      email: 'invitee@example.com',
      teamName: 'Hugo',
      organisationName: 'Hugo_org',
    });
    verifyEmailTokenMock.mockResolvedValue({
      userId: 'user-1',
      credentialEpoch: 1,
      type: 'LOGIN_LINK',
      twoFaEnabled: false,
      acceptedInvite: { inviteId: 'invite-1', orgId: 'org-1', teamId: 'team-1' },
    });

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const landing = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&token=existing-account-invite-token',
      headers: { accept: 'text/html' },
      remoteAddress: '203.0.113.10',
    });

    // GET must not mutate memberships or burn the token (link scanners/prefetchers).
    expect(landing.statusCode).toBe(200);
    expect(landing.headers['content-type']).toContain('text/html');
    expect(landing.headers['referrer-policy']).toBe('strict-origin');
    expect(landing.body).toContain('<form method="POST"');
    expect(landing.body).toContain('Join Hugo');
    expect(verifyEmailTokenMock).not.toHaveBeenCalled();

    const accepted = await app.inject({
      method: 'POST',
      url: '/auth/email/link?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
      headers: {
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'http://127.0.0.1:3000',
      },
      payload: 'token=existing-account-invite-token',
      remoteAddress: '203.0.113.10',
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.headers['content-type']).toContain('text/html');
    expect(accepted.body).toContain('You’re in');
    expect(accepted.body).toContain('Hugo_org');
    expect(verifyEmailTokenMock).toHaveBeenCalledTimes(1);
    expect(renderAuthEntrypointHtmlMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('reports an unusable invitation on POST instead of a login restart that would drop it', async () => {
    validateRegistrationEmailLandingTokenMock.mockResolvedValue('LOGIN_LINK');
    getTeamInviteLandingDataMock.mockResolvedValue({
      tokenType: 'LOGIN_LINK',
      email: 'invitee@example.com',
      teamName: 'Hugo',
      organisationName: 'Hugo_org',
    });
    verifyEmailTokenMock.mockRejectedValue(new AppError('BAD_REQUEST', 400, 'INVITE_INVALID'));

    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/auth/email/link?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
      headers: {
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'http://127.0.0.1:3000',
      },
      payload: 'token=revoked-invite-token',
      remoteAddress: '203.0.113.11',
    });

    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('This invitation can’t be used');
    expect(renderAuthEntrypointHtmlMock).not.toHaveBeenCalled();

    await app.close();
  });

  it('renders the login screen instead of an auth error when the email link has an invalid PKCE challenge', async () => {
    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url:
        '/auth/email/link?' +
        'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
        '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback' +
        '&code_challenge=short' +
        '&code_challenge_method=S256' +
        '&token=invalid-pkce-token',
      headers: { accept: 'text/html' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe('<html>login</html>');
    expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUrl:
          '/auth?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback',
      }),
    );
    expect(validateRegistrationEmailLandingTokenMock).not.toHaveBeenCalled();
    expect(verifyEmailTokenMock).not.toHaveBeenCalled();
    expect(finalizeAuthenticatedUserMock).not.toHaveBeenCalled();

    await app.close();
  });
});

describe('GET /auth/email/link — team chooser wiring (gap-fix B Task 1, design §4.3)', () => {
  beforeEach(() => {
    routeDb.current = authenticationFixtureDb();
    process.env.DATABASE_URL = 'postgres://uoa-auth-route-fixture.invalid/db';
    currentConfig = baseConfig();
    validateRegistrationEmailLandingTokenMock.mockReset().mockResolvedValue('LOGIN_LINK');
    renderAuthEntrypointHtmlMock.mockReset().mockResolvedValue('<html>login</html>');
    finalizeAuthenticatedUserMock.mockReset();
    verifyEmailTokenMock.mockReset().mockResolvedValue({
      userId: 'user-1',
      credentialEpoch: 0,
      twoFaEnabled: false,
      acceptedInvite: null,
    });
    buildSessionChoicesMock.mockReset();
    signLoginSessionMock.mockReset();
    resolveProductTeamBeforeTwoFaMock.mockReset().mockResolvedValue(null);
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.AUTH_SERVICE_IDENTIFIER = 'uoa-auth-service';
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    vi.restoreAllMocks();
  });

  async function getLink() {
    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();
    try {
      return await app.inject({
        method: 'GET',
        url:
          '/auth/email/link?' +
          'config_url=https%3A%2F%2Fclient.example.com%2Fauth-config' +
          '&redirect_url=https%3A%2F%2Fclient.example.com%2Foauth%2Fcallback' +
          PKCE_QUERY +
          '&token=valid-login-link-token',
        headers: { accept: 'text/html' },
      });
    } finally {
      await app.close();
    }
  }

  it('team_selection "off" (default): unchanged — finalizes and redirects with the code', async () => {
    finalizeAuthenticatedUserMock.mockResolvedValue({
      status: 'granted',
      code: 'abc123',
      redirectTo: 'https://client.example.com/oauth/callback?code=abc123',
    });

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('https://client.example.com/oauth/callback?code=abc123');
    expect(buildSessionChoicesMock).not.toHaveBeenCalled();
    expect(signLoginSessionMock).not.toHaveBeenCalled();
  });

  it('pre-binds a recognized product team even when the chooser is off', async () => {
    resolveProductTeamBeforeTwoFaMock.mockResolvedValue({
      orgId: 'org-cross',
      teamId: 'team-cross',
    });
    finalizeAuthenticatedUserMock.mockResolvedValue({
      status: 'granted',
      code: 'abc123',
      redirectTo: 'https://client.example.com/oauth/callback?code=abc123',
    });

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    expect(finalizeAuthenticatedUserMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-cross', teamId: 'team-cross' }),
      expect.anything(),
    );
  });

  it('team_selection "auto" + 2+ ACTIVE teams: redirects to /auth with login_token + flow=team_chooser, PKCE preserved, correct audience', async () => {
    currentConfig = baseConfig({
      login_flow: { email_code_enabled: false, team_selection: 'auto' },
    });
    buildSessionChoicesMock.mockResolvedValue({
      teams: [
        {
          teamId: 'team-1',
          orgId: 'org-1',
          name: 'Design',
          slug: 'design',
          role: 'member',
          iconUrl: null,
        },
        {
          teamId: 'team-2',
          orgId: 'org-1',
          name: 'Engineering',
          slug: 'engineering',
          role: 'owner',
          iconUrl: null,
        },
      ],
      pending_invites: [],
      can_create_org: false,
    });
    signLoginSessionMock.mockResolvedValue('login_token_abc');

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string, 'http://localhost');
    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('login_token')).toBe('login_token_abc');
    expect(location.searchParams.get('flow')).toBe('team_chooser');
    expect(location.searchParams.get('config_url')).toBe('https://client.example.com/auth-config');
    expect(location.searchParams.get('redirect_url')).toBe(
      'https://client.example.com/oauth/callback',
    );
    expect(location.searchParams.get('code_challenge')).toBe(
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    );
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(finalizeAuthenticatedUserMock).not.toHaveBeenCalled();
    // Regression guard (per CLAUDE.md / spec): must sign with LOGIN_SESSION_AUDIENCE, not the
    // auth-service identifier — a past bug signed the bridge with the wrong audience and broke
    // verification downstream at /auth/session-choices and /auth/select-team.
    expect(signLoginSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ audience: LOGIN_SESSION_AUDIENCE }),
      expect.objectContaining({ prisma: expect.anything(), verifiedEvent: { kind: 'local_credential' } }),
    );
  });

  it('team_selection "auto" but only 1 ACTIVE team and no invites: auto-skip binds that team to the code', async () => {
    currentConfig = baseConfig({
      login_flow: { email_code_enabled: false, team_selection: 'auto' },
    });
    buildSessionChoicesMock.mockResolvedValue({
      teams: [
        {
          teamId: 'team-1',
          orgId: 'org-1',
          name: 'Solo',
          slug: 'solo',
          role: 'owner',
          iconUrl: null,
        },
      ],
      pending_invites: [],
      can_create_org: false,
    });
    finalizeAuthenticatedUserMock.mockResolvedValue({
      status: 'granted',
      code: 'abc123',
      redirectTo: 'https://client.example.com/oauth/callback?code=abc123',
    });

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('https://client.example.com/oauth/callback?code=abc123');
    expect(signLoginSessionMock).not.toHaveBeenCalled();
    expect(finalizeAuthenticatedUserMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        teamId: 'team-1',
      }),
      expect.anything(),
    );
  });

  it('invite-bound link carries its accepted scope and never interposes the chooser', async () => {
    currentConfig = baseConfig({
      login_flow: { email_code_enabled: false, team_selection: 'auto' },
    });
    verifyEmailTokenMock.mockResolvedValue({
      userId: 'user-1',
      credentialEpoch: 0,
      twoFaEnabled: false,
      acceptedInvite: { inviteId: 'invite-1', orgId: 'org-invite', teamId: 'team-invite' },
    });
    finalizeAuthenticatedUserMock.mockResolvedValue({
      status: 'granted',
      code: 'abc123',
      redirectTo: 'https://client.example.com/oauth/callback?code=abc123',
    });

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('https://client.example.com/oauth/callback?code=abc123');
    expect(buildSessionChoicesMock).not.toHaveBeenCalled();
    expect(signLoginSessionMock).not.toHaveBeenCalled();
    expect(finalizeAuthenticatedUserMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-invite', teamId: 'team-invite' }),
      expect.anything(),
    );
  });

  it('zero teams with create permission redirects to the chooser instead of finalizing unscoped', async () => {
    currentConfig = baseConfig({
      login_flow: { email_code_enabled: false, team_selection: 'auto' },
    });
    buildSessionChoicesMock.mockResolvedValue({
      teams: [],
      pending_invites: [],
      can_create_org: true,
    });
    signLoginSessionMock.mockResolvedValue('login_token_create');

    const res = await getLink();

    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string, 'http://localhost');
    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('flow')).toBe('team_chooser');
    expect(location.searchParams.get('login_token')).toBe('login_token_create');
    expect(finalizeAuthenticatedUserMock).not.toHaveBeenCalled();
  });
});
