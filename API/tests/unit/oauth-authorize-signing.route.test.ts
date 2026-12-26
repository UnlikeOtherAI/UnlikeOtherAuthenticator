import { exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const getOAuthClientMock = vi.fn();
const renderAuthEntrypointHtmlMock = vi.fn();

vi.mock('../../src/services/oauth/client.service.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/oauth/client.service.js')>(
    '../../src/services/oauth/client.service.js',
  );
  return {
    ...actual,
    getOAuthClient: (...args: unknown[]) => getOAuthClientMock(...args),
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

const envNames = [
  'SHARED_SECRET',
  'DATABASE_URL',
  'MCP_OAUTH_PUBLIC_PROFILE_ENABLED',
  'MCP_OAUTH_DOMAIN',
  'MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK',
] as const;

const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]])) as Record<
  (typeof envNames)[number],
  string | undefined
>;

describe('GET /oauth/authorize query sanitization', () => {
  beforeAll(async () => {
    const { privateKey } = await generateKeyPair('RS256', { extractable: true });
    const privateJwk = { ...(await exportJWK(privateKey)), kid: 'test-authorize-kid', use: 'sig', alg: 'RS256' };
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    process.env.MCP_OAUTH_PUBLIC_PROFILE_ENABLED = 'true';
    process.env.MCP_OAUTH_DOMAIN = 'oauth.test.example';
    process.env.MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK = JSON.stringify(privateJwk);
  });

  afterAll(() => {
    for (const name of envNames) {
      const value = originalEnv[name];
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    getOAuthClientMock.mockReset().mockResolvedValue({
      clientId: 'mcp_test_client',
      redirectUris: ['https://client.example/callback'],
      scopes: ['profile'],
      nativeApp: null,
    });
    renderAuthEntrypointHtmlMock.mockReset().mockResolvedValue('<!doctype html><html><body>ok</body></html>');
  });

  it('preserves flow=signatures and signing_token while stripping handoff_target', async () => {
    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          '/oauth/authorize?response_type=code&client_id=mcp_test_client' +
          '&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback' +
          '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ' +
          '&code_challenge_method=S256' +
          '&flow=signatures&signing_token=opaque-signing-token-123' +
          '&handoff_target=https%3A%2F%2Fevil.example%2Fphish',
      });

      expect(response.statusCode).toBe(200);
      expect(renderAuthEntrypointHtmlMock).toHaveBeenCalledTimes(1);
      const renderedInput = renderAuthEntrypointHtmlMock.mock.calls[0]?.[0] as {
        requestUrl?: string;
      };
      const parsed = new URL(renderedInput.requestUrl ?? '', 'https://auth.example');
      expect(parsed.pathname).toBe('/oauth/authorize');
      expect(parsed.searchParams.get('flow')).toBe('signatures');
      expect(parsed.searchParams.get('signing_token')).toBe('opaque-signing-token-123');
      expect(parsed.searchParams.has('handoff_target')).toBe(false);

      const fragmentFlow = await app.inject({
        method: 'GET',
        url:
          '/oauth/authorize?response_type=code&client_id=mcp_test_client' +
          '&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback' +
          '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ' +
          '&code_challenge_method=S256' +
          '&flow=signatures',
      });
      expect(fragmentFlow.statusCode).toBe(200);
      expect(fragmentFlow.headers['referrer-policy']).toBe('no-referrer');
      const fragmentRendered = renderAuthEntrypointHtmlMock.mock.calls[1]?.[0] as {
        requestUrl?: string;
      };
      const parsedFragment = new URL(fragmentRendered.requestUrl ?? '', 'https://auth.example');
      expect(parsedFragment.searchParams.get('flow')).toBe('signatures');
      expect(parsedFragment.searchParams.has('signing_token')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('strips non-signature flow values and stray signing_token parameters', async () => {
    const { createApp } = await import('../../src/app.js');
    const app = await createApp();
    await app.ready();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          '/oauth/authorize?response_type=code&client_id=mcp_test_client' +
          '&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback' +
          '&code_challenge=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ' +
          '&code_challenge_method=S256' +
          '&flow=team_chooser&signing_token=stray-token&login_token=evil',
      });

      expect(response.statusCode).toBe(200);
      const renderedInput = renderAuthEntrypointHtmlMock.mock.calls[0]?.[0] as {
        requestUrl?: string;
      };
      const parsed = new URL(renderedInput.requestUrl ?? '', 'https://auth.example');
      expect(parsed.searchParams.has('flow')).toBe(false);
      expect(parsed.searchParams.has('signing_token')).toBe(false);
      expect(parsed.searchParams.has('login_token')).toBe(false);
    } finally {
      await app.close();
    }
  });
});
