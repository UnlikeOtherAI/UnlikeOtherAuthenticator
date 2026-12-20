import fastify, { type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerErrorHandler } from '../../src/middleware/error-handler.js';
import { reserveAttempt } from '../../src/middleware/rate-limiter.js';
import { resolveTrustProxy } from '../../src/config/trust-proxy.js';
import { checkCredential, recoveryMailboxLimit } from '../../src/routes/auth/credential-attempts.js';
import { loginRateLimiter, twoFactorVerifyRateLimiter } from '../../src/routes/auth/rate-limit-keys.js';
import { AppError, RateLimitError } from '../../src/utils/errors.js';

function denied(): Promise<never> {
  return Promise.reject(new AppError('UNAUTHORIZED', 401));
}
const accepted = async () => true;
const req = (ip: string) => ({ ip, body: {} }) as FastifyRequest;
afterEach(() => { vi.useRealTimers(); });

describe('credential limits', () => {
  it.each(['password', 'verify', 'enroll'] as const)('resets only the successful %s identity', async kind => {
    const request = req('192.0.2.1');
    for (const subject of ['one', 'two']) {
      for (let i = 0; i < 4; i++) {
        await expect(checkCredential(request, kind, subject, denied)).rejects.toMatchObject({ statusCode: 401 });
      }
    }
    await checkCredential(request, kind, 'one', accepted);
    for (let i = 0; i < 4; i++) {
      await expect(checkCredential(request, kind, 'one', denied)).rejects.toMatchObject({ statusCode: 401 });
    }
    await checkCredential(request, kind, 'one', accepted);
    await expect(checkCredential(request, kind, 'two', denied)).rejects.toMatchObject({ statusCode: 401 });
    const check = vi.fn(accepted);
    await expect(checkCredential(request, kind, 'two', check)).rejects.toMatchObject({ statusCode: 429, scope: 'identity' });
    expect(check).not.toHaveBeenCalled();
  });

  it('preserves factor failures after password success and across new challenges', async () => {
    for (let i = 0; i < 5; i++) {
      const request = req('192.0.2.' + (20 + i));
      request.body = { twofa_token: 'synthetic-challenge-' + i };
      await twoFactorVerifyRateLimiter(request);
      await expect(checkCredential(request, 'verify', 'protected', denied)).rejects.toMatchObject({ statusCode: 401 });
    }
    await checkCredential(req('192.0.2.10'), 'password', 'protected', accepted);
    await expect(checkCredential(req('192.0.2.11'), 'verify', 'protected', accepted))
      .rejects.toMatchObject({ statusCode: 429, scope: 'identity' });
  });

  it('separates verified services for the same recovery mailbox, even when unknown', async () => {
    const reset = (domain: string, email = 'member@example.test') =>
      recoveryMailboxLimit({ config: { domain }, body: { email } } as FastifyRequest);
    for (let i = 0; i < 3; i++) await reset('admin.example.test');
    await reset('product.example.test');
    await checkCredential(req('192.0.2.12'), 'password', 'member@example.test', accepted);
    await expect(reset('admin.example.test', ' Member@EXAMPLE.test ')).rejects.toMatchObject({
      statusCode: 429, scope: 'identity', retryAfter: 3600,
    });
  });

  it('keeps a simultaneous failure and ignores settlements from an expired window', () => {
    vi.useFakeTimers();
    const reserve = () => reserveAttempt('simultaneous', 2, 1000, 'identity');
    const success = reserve();
    const failure = reserve();
    expect(reserve).toThrow(RateLimitError);
    failure('failure');
    success('success');
    const pending = reserve();
    expect(reserve).toThrow(RateLimitError);
    vi.advanceTimersByTime(1000);
    reserve()('failure');
    pending('success');
    reserve()('failure');
    expect(reserve).toThrow(RateLimitError);
  });

  it('allows successive office sign-ins but retains the shared failed attempts', async () => {
    const app = fastify({ trustProxy: resolveTrustProxy({ TRUST_PROXY: '172.18.0.10' }) });
    registerErrorHandler(app);
    let next = 0;
    app.post('/factor', { preHandler: twoFactorVerifyRateLimiter }, async request => {
      const { valid } = request.body as { valid: boolean };
      return checkCredential(request, 'verify', 'member-' + next, valid ? accepted : denied);
    });
    const submit = (valid: boolean, address = '203.0.113.4') => app.inject({
      method: 'POST', url: '/factor', remoteAddress: '172.18.0.10',
      headers: { 'x-forwarded-for': address },
      payload: { twofa_token: 'office-' + (++next), valid },
    });
    try {
      for (let i = 0; i < 8; i++) expect((await submit(true)).statusCode).toBe(200);
      for (let i = 0; i < 4; i++) expect((await submit(false)).statusCode).toBe(401);
      expect((await submit(true)).statusCode).toBe(200);
      expect((await submit(false)).statusCode).toBe(401);
      const blocked = await submit(true);
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(900);
      expect(blocked.body).not.toContain('office-');
      expect((await submit(true, '203.0.113.5')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('does not make successful password sign-ins spend the office failure budget', async () => {
    for (let i = 0; i < 15; i++) {
      const request = req('203.0.113.50');
      await loginRateLimiter(request);
      await checkCredential(request, 'password', 'repeat@example.test', accepted);
    }
  });
});
