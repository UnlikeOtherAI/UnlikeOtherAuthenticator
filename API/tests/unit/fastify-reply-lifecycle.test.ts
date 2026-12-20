import fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { HTTP_CONNECTION_TIMEOUT_MS } from '../../src/db/transaction-timeouts.js';
import { registerErrorHandler } from '../../src/middleware/error-handler.js';

type CapturedLogRecord = {
  level?: number;
  msg?: string;
  err?: { code?: string; message?: string };
};

function createWarnErrorLogCapture(): {
  stream: { write: (chunk: string) => void };
  records: CapturedLogRecord[];
  clear: () => void;
} {
  const records: CapturedLogRecord[] = [];
  let pending = '';

  const ingest = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as CapturedLogRecord;
      if (typeof parsed.level === 'number' && parsed.level >= 40) {
        records.push(parsed);
      }
    } catch {
      records.push({ level: 50, msg: trimmed });
    }
  };

  return {
    stream: {
      write(chunk: string): void {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) ingest(line);
      },
    },
    records,
    clear(): void {
      records.length = 0;
      pending = '';
    },
  };
}

function findReplyLifecycleErrors(records: CapturedLogRecord[]): CapturedLogRecord[] {
  return records.filter((record) => {
    const haystacks = [record.msg, record.err?.code, record.err?.message].filter(
      (value): value is string => typeof value === 'string',
    );
    return haystacks.some(
      (text) =>
        text.includes('ERR_HTTP_HEADERS_SENT') ||
        text.includes('FST_ERR_REP_ALREADY_SENT') ||
        text.includes('Reply was already sent'),
    );
  });
}

async function flushPendingIO(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe('Fastify 5 reply lifecycle over real HTTP', () => {
  const savedDatabaseUrl = process.env.DATABASE_URL;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (savedDatabaseUrl === undefined) {
      Reflect.deleteProperty(process.env, 'DATABASE_URL');
    } else {
      process.env.DATABASE_URL = savedDatabaseUrl;
    }
  });

  it('emits zero ERR_HTTP_HEADERS_SENT or FST_ERR_REP_ALREADY_SENT across real routes', async () => {
    Reflect.deleteProperty(process.env, 'DATABASE_URL');
    const capture = createWarnErrorLogCapture();

    app = await createApp({
      logger: {
        level: 'warn',
        stream: capture.stream,
      },
    });

    // Probe a bulkhead-gated `/org/*` route that awaits async work and calls
    // `reply.send(...)` without `return reply`, matching `/org/me` and `/org/**/members`.
    app.get('/org/__reply-lifecycle-probe', async (_request, reply) => {
      await Promise.resolve();
      reply.header('Cache-Control', 'private, no-store').status(200).send({ ok: true });
    });

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    // Clear the expected startup warning ("DATABASE_URL not set; database is disabled").
    capture.clear();

    const health = await fetch(`${baseUrl}/health`);
    await health.text();
    expect(health.status).toBe(200);

    const root = await fetch(`${baseUrl}/`);
    await root.text();
    expect(root.status).toBe(200);

    const llm = await fetch(`${baseUrl}/llm`);
    await llm.text();
    expect(llm.status).toBe(200);

    const api = await fetch(`${baseUrl}/api`);
    await api.text();
    expect(api.status).toBe(200);

    const admin = await fetch(`${baseUrl}/admin`, { redirect: 'manual' });
    await admin.text();
    expect(admin.status).toBe(302);
    expect(admin.headers.get('location')).toBe('/admin/');

    const configJwks = await fetch(`${baseUrl}/.well-known/jwks.json`);
    await configJwks.text();
    expect(configJwks.status).toBe(200);

    const oauthJwks = await fetch(`${baseUrl}/oauth/jwks.json`);
    await oauthJwks.text();
    expect([200, 404]).toContain(oauthJwks.status);

    const notFound = await fetch(`${baseUrl}/__not-found-reply-lifecycle-probe`);
    await notFound.text();
    expect(notFound.status).toBe(404);

    const bulkheadProbe = await fetch(`${baseUrl}/org/__reply-lifecycle-probe`);
    expect(await bulkheadProbe.json()).toEqual({ ok: true });
    expect(bulkheadProbe.status).toBe(200);
    expect(bulkheadProbe.headers.get('server-timing')).toMatch(
      /queue;dur=[0-9.]+, total;dur=[0-9.]+/,
    );

    await flushPendingIO();
    expect(findReplyLifecycleErrors(capture.records)).toEqual([]);
    expect(capture.records).toEqual([]);

    // Also exercise the real bulkhead-gated `/org/me` route on an error response path.
    const orgMe = await fetch(`${baseUrl}/org/me?domain=example.com`);
    await orgMe.text();
    expect(orgMe.status).toBe(401);
    expect(orgMe.headers.get('server-timing')).toMatch(
      /queue;dur=[0-9.]+, total;dur=[0-9.]+/,
    );

    await flushPendingIO();
    expect(app.server.timeout).toBe(HTTP_CONNECTION_TIMEOUT_MS);
    expect(findReplyLifecycleErrors(capture.records)).toEqual([]);
  });

  it('guards setErrorHandler when reply.sent or headersSent is already true', async () => {
    const capture = createWarnErrorLogCapture();
    app = fastify({
      logger: {
        level: 'warn',
        stream: capture.stream,
      },
    });
    registerErrorHandler(app);

    app.get(
      '/post-end-error',
      {
        onSend: (_request, reply, _payload, done) => {
          reply.raw.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          reply.raw.end('already-sent');
          done(new Error('late-on-send-failure'));
        },
      },
      async () => 'ignored',
    );

    app.get('/post-headers-throw', (_request, reply) => {
      reply.raw.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      reply.raw.write('partial');
      throw new Error('post-headers-failure');
    });

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    capture.clear();

    const postEnd = await fetch(`${baseUrl}/post-end-error`);
    expect(postEnd.status).toBe(200);
    expect(await postEnd.text()).toBe('already-sent');

    // Headers were flushed before the throw; error-handler destroys the unfinished raw
    // stream instead of calling reply.send() again or leaving the peer hanging.
    await fetch(`${baseUrl}/post-headers-throw`)
      .then((res) => res.text())
      .catch(() => 'aborted');

    await flushPendingIO();

    expect(findReplyLifecycleErrors(capture.records)).toEqual([]);
    const messages = capture.records.map((record) => record.err?.message);
    expect(messages).toContain('late-on-send-failure');
    expect(messages).toContain('post-headers-failure');
  });
});
