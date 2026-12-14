import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/config/env.js';
import type { ClientConfig } from '../../src/services/config.service.js';
import { requestRegistrationInstructions } from '../../src/services/auth-register.service.js';
import { testUiTheme } from '../helpers/test-config.js';

type PrismaUserFindUniqueArgs = {
  where: { userKey: string };
  select: { id: true; tokenVersion: true };
};

type PrismaVerificationTokenCreateArgs = {
  data: Record<string, unknown>;
};

type PrismaStub = {
  user: {
    findUnique: (
      args: PrismaUserFindUniqueArgs,
    ) => Promise<{ id: string; tokenVersion: number } | null>;
  };
  verificationToken: {
    create: (args: PrismaVerificationTokenCreateArgs) => Promise<{ id: string }>;
  };
  domainRole?: {
    findFirst: () => Promise<null>;
  };
};

function testEnv(overrides?: Partial<Env>): Env {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 3000,
    PUBLIC_BASE_URL: 'https://auth.example.com',
    LOG_LEVEL: 'info',
    SHARED_SECRET: 'test-shared-secret-with-enough-length',
    AUTH_SERVICE_IDENTIFIER: 'uoa-auth-service',
    DATABASE_URL: 'postgres://example.invalid/db',
    ACCESS_TOKEN_TTL: '30m',
    LOG_RETENTION_DAYS: 90,
    AI_TRANSLATION_PROVIDER: 'disabled',
    OPENAI_API_KEY: undefined,
    OPENAI_MODEL: undefined,
    ...overrides,
  };
}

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
    ...overrides,
  };
}

describe('requestRegistrationInstructions', () => {
  it('creates a LOGIN_LINK token and sends neutral registration email for an existing user', async () => {
    const findUnique = vi
      .fn<PrismaStub['user']['findUnique']>()
      .mockResolvedValue({ lifecycleStatus: 'ACTIVE', id: 'u1', tokenVersion: 7 });
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't1' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'existing@example.com',
        config: baseConfig(),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token123',
        hashEmailToken: () => 'hash123',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(findUnique).toHaveBeenCalledWith({
      where: { userKey: 'existing@example.com', lifecycleStatus: 'ACTIVE' },
      select: { id: true, tokenVersion: true },
    });

    expect(createToken).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'LOGIN_LINK',
        email: 'existing@example.com',
        userKey: 'existing@example.com',
        domain: null,
        configUrl: 'https://client.example.com/auth-config',
        tokenHash: 'hash123',
        userId: 'u1',
        tokenVersion: 7,
      }),
    });

    expect(sendAccountExistsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'existing@example.com',
        link: 'https://auth.example.com/auth/email/link?token=token123&config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
      }),
    );
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailEmail).not.toHaveBeenCalled();
  });

  it('returns existing_user without creating a token when the client opts into inline sign-in', async () => {
    const findUnique = vi
      .fn<PrismaStub['user']['findUnique']>()
      .mockResolvedValue({ lifecycleStatus: 'ACTIVE', id: 'u1', tokenVersion: 7 });
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't1' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    const result = await requestRegistrationInstructions(
      {
        email: 'existing@example.com',
        config: baseConfig({ existing_user_registration_behavior: 'inline_sign_in' }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token123',
        hashEmailToken: () => 'hash123',
        sendAccountExistsEmail,
      },
    );

    expect(result).toEqual({ status: 'existing_user' });
    expect(createToken).not.toHaveBeenCalled();
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
  });

  it('creates a VERIFY_EMAIL_SET_PASSWORD token and sends verification instructions for a new user', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>().mockResolvedValue(null);
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't2' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'new@example.com',
        config: baseConfig({ user_scope: 'per_domain' }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token456',
        hashEmailToken: () => 'hash456',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(findUnique).toHaveBeenCalledWith({
      where: { userKey: 'client.example.com|new@example.com', lifecycleStatus: 'ACTIVE' },
      select: { id: true, tokenVersion: true },
    });

    expect(createToken).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'VERIFY_EMAIL_SET_PASSWORD',
        email: 'new@example.com',
        userKey: 'client.example.com|new@example.com',
        domain: 'client.example.com',
        configUrl: 'https://client.example.com/auth-config',
        tokenHash: 'hash456',
        userId: null,
        tokenVersion: null,
      }),
    });

    expect(sendVerifyEmailSetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'new@example.com',
        link: 'https://auth.example.com/auth/email/link?token=token456&config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
      }),
    );
    expect(sendVerifyEmailSetPasswordEmail.mock.calls[0][0].link).not.toContain('login-link');
    expect(sendVerifyEmailSetPasswordEmail.mock.calls[0][0].link).not.toContain(
      'verify-set-password',
    );
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailEmail).not.toHaveBeenCalled();
  });

  it('creates a VERIFY_EMAIL token and sends passwordless verification instructions when registration_mode=passwordless', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>().mockResolvedValue(null);
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't2b' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'new@example.com',
        config: baseConfig({ registration_mode: 'passwordless' }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token789',
        hashEmailToken: () => 'hash789',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(createToken).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'VERIFY_EMAIL',
        email: 'new@example.com',
      }),
    });

    expect(sendVerifyEmailEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'new@example.com',
        link: 'https://auth.example.com/auth/email/link?token=token789&config_url=https%3A%2F%2Fclient.example.com%2Fauth-config',
      }),
    );
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
  });

  it('reports what happened to the email for the sign-up funnel without changing the reply', async () => {
    const run = async (params: {
      existing: { id: string; tokenVersion: number } | null;
      delivered: boolean;
      config?: Partial<ClientConfig>;
    }) =>
      requestRegistrationInstructions(
        {
          email: 'person@example.com',
          config: baseConfig(params.config),
          configUrl: 'https://client.example.com/auth-config',
        },
        {
          env: testEnv(),
          prisma: {
            user: { findUnique: async () => params.existing },
            verificationToken: { create: async () => ({ id: 't' }) },
          } as never,
          sharedSecret: 'pepper',
          consumeAccountFlowTimingBudget: async () => undefined,
          isPrincipalBannedForRegistration: async () => false,
          sendAccountExistsEmail: async () => params.delivered,
          sendVerifyEmailEmail: async () => params.delivered,
          sendVerifyEmailSetPasswordEmail: async () => params.delivered,
        },
      );

    await expect(run({ existing: null, delivered: true })).resolves.toEqual({
      status: 'sent',
      delivery: 'verification_sent',
    });
    await expect(run({ existing: null, delivered: false })).resolves.toEqual({
      status: 'sent',
      delivery: 'verification_failed',
    });
    await expect(
      run({ existing: { id: 'u1', tokenVersion: 0 }, delivered: true }),
    ).resolves.toEqual({ status: 'sent', delivery: 'login_link_sent' });
    await expect(
      run({ existing: { id: 'u1', tokenVersion: 0 }, delivered: false }),
    ).resolves.toEqual({ status: 'sent', delivery: 'login_link_failed' });
    await expect(
      run({ existing: null, delivered: true, config: { allow_registration: false } }),
    ).resolves.toEqual({ status: 'sent', delivery: 'blocked' });
  });

  it('is a no-op when the database is disabled', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>();
    const createToken = vi.fn<PrismaStub['verificationToken']['create']>();
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'any@example.com',
        config: baseConfig(),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv({ DATABASE_URL: undefined, PUBLIC_BASE_URL: undefined }),
        prisma,
        sendAccountExistsEmail,
      },
    );

    expect(findUnique).not.toHaveBeenCalled();
    expect(createToken).not.toHaveBeenCalled();
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
  });

  it('silently blocks registration when allow_registration is false for a new user', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>().mockResolvedValue(null);
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't3' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'new@example.com',
        config: baseConfig({ allow_registration: false }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token789',
        hashEmailToken: () => 'hash789',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(createToken).not.toHaveBeenCalled();
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
  });

  it('allows only an exact bootstrap email to register on the Admin domain', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>().mockResolvedValue(null);
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't-admin' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
      domainRole: { findFirst: async () => null },
    };
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const env = testEnv({
      ADMIN_AUTH_DOMAIN: 'admin.example.com',
      ADMIN_BOOTSTRAP_EMAILS: 'jeromej@cadeom.com',
      ADMIN_REGISTRATION_ENABLED: true,
    });
    const config = baseConfig({
      domain: 'admin.example.com',
      allowed_registration_domains: ['cadeom.com'],
    });

    const allowed = await requestRegistrationInstructions(
      {
        email: 'JeromeJ@cadeom.com',
        config,
        configUrl: 'https://admin.example.com/internal/admin/config',
      },
      {
        env,
        prisma,
        sharedSecret: 'pepper',
        generateEmailToken: () => 'admin-token',
        hashEmailToken: () => 'admin-hash',
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(allowed).toEqual({ status: 'sent', delivery: 'verification_sent' });
    expect(createToken).toHaveBeenCalledTimes(1);
    expect(sendVerifyEmailSetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'jeromej@cadeom.com' }),
    );

    createToken.mockClear();
    sendVerifyEmailSetPasswordEmail.mockClear();

    const blocked = await requestRegistrationInstructions(
      {
        email: 'another@cadeom.com',
        config,
        configUrl: 'https://admin.example.com/internal/admin/config',
      },
      {
        env,
        prisma,
        sharedSecret: 'pepper',
        consumeAccountFlowTimingBudget: async () => undefined,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(blocked).toEqual({ status: 'sent', delivery: 'blocked' });
    expect(createToken).not.toHaveBeenCalled();
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
  });

  it('silently blocks registration when the new user email domain is not allowed', async () => {
    const findUnique = vi.fn<PrismaStub['user']['findUnique']>().mockResolvedValue(null);
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't4' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'new@gmail.com',
        config: baseConfig({
          allowed_registration_domains: ['company.com'],
        }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'token999',
        hashEmailToken: () => 'hash999',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(createToken).not.toHaveBeenCalled();
    expect(sendAccountExistsEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
  });

  it('still sends neutral registration email for existing users even when domain restrictions are configured', async () => {
    const findUnique = vi
      .fn<PrismaStub['user']['findUnique']>()
      .mockResolvedValue({ lifecycleStatus: 'ACTIVE', id: 'u2', tokenVersion: 11 });
    const createToken = vi
      .fn<PrismaStub['verificationToken']['create']>()
      .mockResolvedValue({ id: 't5' });
    const prisma: PrismaStub = {
      user: { findUnique },
      verificationToken: { create: createToken },
    };

    const sendAccountExistsEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );
    const sendVerifyEmailSetPasswordEmail = vi.fn<
      (params: { to: string; link: string }) => Promise<void>
    >(async () => undefined);
    const sendVerifyEmailEmail = vi.fn<(params: { to: string; link: string }) => Promise<void>>(
      async () => undefined,
    );

    await requestRegistrationInstructions(
      {
        email: 'existing@gmail.com',
        config: baseConfig({
          allowed_registration_domains: ['company.com'],
        }),
        configUrl: 'https://client.example.com/auth-config',
      },
      {
        env: testEnv(),
        prisma,
        sharedSecret: 'pepper',
        now: () => new Date('2026-02-10T00:00:00.000Z'),
        generateEmailToken: () => 'tokenexisting',
        hashEmailToken: () => 'hashexisting',
        sendAccountExistsEmail,
        sendVerifyEmailEmail,
        sendVerifyEmailSetPasswordEmail,
      },
    );

    expect(createToken).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'LOGIN_LINK',
        email: 'existing@gmail.com',
        userId: 'u2',
        tokenVersion: 11,
      }),
    });
    expect(sendAccountExistsEmail).toHaveBeenCalledTimes(1);
    expect(sendVerifyEmailEmail).not.toHaveBeenCalled();
    expect(sendVerifyEmailSetPasswordEmail).not.toHaveBeenCalled();
  });

  it('does not let request_access bypass the Admin bootstrap allowlist', async () => {
    const createToken = vi.fn().mockResolvedValue({ id: 'should-not-exist' });
    const result = await requestRegistrationInstructions(
      {
        email: 'attacker@example.com',
        config: baseConfig({ domain: 'admin.example.com', allow_registration: false }),
        configUrl: 'https://admin.example.com/auth-config',
        requestAccess: true,
      },
      {
        env: testEnv({
          ADMIN_AUTH_DOMAIN: 'admin.example.com',
          ADMIN_BOOTSTRAP_EMAILS: 'allowed@example.com',
        }),
        prisma: {
          user: { findUnique: async () => null },
          domainRole: { findFirst: async () => null },
          verificationToken: { create: createToken },
        } as never,
        consumeAccountFlowTimingBudget: async () => undefined,
        isPrincipalBannedForRegistration: async () => false,
      },
    );

    expect(result).toEqual({ status: 'sent', delivery: 'blocked' });
    expect(createToken).not.toHaveBeenCalled();
  });

  it('does not open email/password bootstrap on a Google-only Admin config', async () => {
    const createToken = vi.fn().mockResolvedValue({ id: 'should-not-exist' });
    const result = await requestRegistrationInstructions(
      {
        email: 'allowed@example.com',
        config: baseConfig({
          domain: 'admin.example.com',
          allow_registration: false,
          enabled_auth_methods: ['google'],
        }),
        configUrl: 'https://admin.example.com/auth-config',
      },
      {
        env: testEnv({ ADMIN_AUTH_DOMAIN: 'admin.example.com', ADMIN_REGISTRATION_ENABLED: true }),
        prisma: {
          user: { findUnique: async () => null },
          domainRole: { findFirst: async () => null },
          verificationToken: { create: createToken },
        } as never,
        consumeAccountFlowTimingBudget: async () => undefined,
        isPrincipalBannedForRegistration: async () => false,
      },
    );

    expect(result).toEqual({ status: 'sent', delivery: 'blocked' });
    expect(createToken).not.toHaveBeenCalled();
  });

  it('allows the listed initial Admin to register even when ordinary registration is disabled', async () => {
    const createToken = vi.fn().mockResolvedValue({ id: 'bootstrap-token' });
    const result = await requestRegistrationInstructions(
      {
        email: 'allowed@example.com',
        config: baseConfig({ domain: 'admin.example.com', allow_registration: false }),
        configUrl: 'https://admin.example.com/auth-config',
        requestAccess: true,
      },
      {
        env: testEnv({
          ADMIN_AUTH_DOMAIN: 'admin.example.com',
          ADMIN_BOOTSTRAP_EMAILS: 'allowed@example.com',
          ADMIN_REGISTRATION_ENABLED: true,
        }),
        prisma: {
          user: { findUnique: async () => null },
          domainRole: { findFirst: async () => null },
          verificationToken: { create: createToken },
        } as never,
        sharedSecret: 'pepper',
        consumeAccountFlowTimingBudget: async () => undefined,
        isPrincipalBannedForRegistration: async () => false,
        sendVerifyEmailSetPasswordEmail: async () => undefined,
      },
    );

    expect(result).toEqual({ status: 'sent', delivery: 'verification_sent' });
    expect(createToken).toHaveBeenCalledTimes(1);
  });
});
