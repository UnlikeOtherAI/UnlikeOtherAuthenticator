import { createHmac } from 'node:crypto';

import type nodemailer from 'nodemailer';

import type { Env } from '../config/env.js';

type SesModule = typeof import('@aws-sdk/client-ses');

export type EmailProviderName = 'disabled' | 'smtp' | 'ses' | 'sendgrid';

export type EmailMessage = {
  suppressContentLog?: boolean;
  to: string;
  subject: string;
  text: string;
  html?: string;
  from?: string;
  /** Display name shown beside `from`; the address itself stays the configured EMAIL_FROM. */
  fromName?: string;
  replyTo?: string;
};

export type EmailProvider = {
  name: EmailProviderName;
  send: (message: EmailMessage) => Promise<void>;
};

export type EmailProviderDeps = {
  nodemailer?: typeof nodemailer;
  loadSesModule?: () => Promise<SesModule>;
  loadSendgridModule?: () => Promise<unknown>;
};

export class ProviderSendError extends Error {
  readonly safeContext: Record<string, unknown>;

  constructor(message: string, safeContext: Record<string, unknown>) {
    super(message);
    this.name = 'ProviderSendError';
    this.safeContext = safeContext;
  }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function sanitizeHeaderText(value: string | undefined): string {
  return (value ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

// 45 UTF-8 bytes encode to 60 base64 chars -> 72 chars with `=?UTF-8?B?...?=` (RFC 2047 <= 75).
const MAX_RFC2047_CHUNK_BYTES = 45;

function encodeRfc2047Words(text: string): string {
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chunkBytes > 0 && chunkBytes + chBytes > MAX_RFC2047_CHUNK_BYTES) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += chBytes;
  }
  if (chunk) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
  }
  return words.join(' ');
}

/**
 * `From` as one header string for providers that take a string: RFC 2047 encoded-words keep a
 * display name with quotes, commas, long text, or non-ASCII characters from breaking the address.
 */
export function formatFromHeader(address: string, name?: string): string {
  const safeAddress = sanitizeHeaderText(address);
  const cleaned = sanitizeHeaderText(name);
  if (!cleaned) return safeAddress;
  return `${encodeRfc2047Words(cleaned)} <${safeAddress}>`;
}

function resolveProviderName(env: Env): EmailProviderName {
  return env.EMAIL_PROVIDER ?? 'disabled';
}

function loadSesModule(): Promise<SesModule> {
  return import('@aws-sdk/client-ses');
}

function loadSendgridModule(): Promise<unknown> {
  return import('@sendgrid/mail');
}

export function safeEmailLog(env: Env, message: EmailMessage): void {
  // Email bodies contain bearer links (tokens). Never log them in production.
  // The recipient address is PII that would accumulate in Cloud Run logs, so the production line
  // keeps only the subject plus a recipient hint: an HMAC-SHA256 of the address keyed by
  // SHARED_SECRET, truncated to 12 hex chars. The hint is stable per recipient, so an operator can
  // correlate lines for one user across a log window, and it stops bulk harvesting of addresses
  // from logs — but it is not anonymity: anyone who learns SHARED_SECRET can recompute hints for
  // candidate addresses and match them, and 12 hex chars is only a correlation key, not a
  // collision-free identifier.
  if (env.NODE_ENV === 'production' || message.suppressContentLog) {
    const toHint = createHmac('sha256', env.SHARED_SECRET)
      .update(message.to, 'utf8')
      .digest('hex')
      .slice(0, 12);
    console.info('[email]', { to: `hmac-sha256:${toHint}...`, subject: message.subject });
    return;
  }

  if (env.NODE_ENV === 'test') return;

  console.info('[email:dev]', {
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
}

function createDisabledProvider(env: Env): EmailProvider {
  return {
    name: 'disabled',
    async send(message) {
      safeEmailLog(env, message);
    },
  };
}

function createSmtpProvider(env: Env, deps?: EmailProviderDeps): EmailProvider {
  const host = env.SMTP_HOST;
  const port = env.SMTP_PORT ?? 587;
  const secure = parseBoolean(env.SMTP_SECURE, false);

  // Don't fail server startup if SMTP is misconfigured; callers handle failures generically.
  if (!host) {
    return {
      name: 'smtp',
      async send() {
        throw new Error('SMTP_HOST is required when EMAIL_PROVIDER=smtp');
      },
    };
  }

  let transporterPromise: Promise<ReturnType<typeof nodemailer.createTransport>> | undefined;
  const getTransporter = () => {
    transporterPromise ??= (async () => {
      const nm = deps?.nodemailer ?? (await import('nodemailer')).default;
      return nm.createTransport({
        host,
        port,
        secure,
        auth:
          env.SMTP_USER && env.SMTP_PASSWORD
            ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }
            : undefined,
      });
    })();
    return transporterPromise;
  };

  return {
    name: 'smtp',
    async send(message) {
      if (!message.from) {
        throw new Error('EMAIL_FROM is required when EMAIL_PROVIDER=smtp');
      }
      const safeFromName = sanitizeHeaderText(message.fromName);
      const transporter = await getTransporter();
      await transporter.sendMail({
        from: safeFromName ? { name: safeFromName, address: message.from } : message.from,
        to: message.to,
        replyTo: message.replyTo,
        subject: sanitizeHeaderText(message.subject),
        text: message.text,
        html: message.html,
      });
    },
  };
}

function createSesProvider(env: Env, deps?: EmailProviderDeps): EmailProvider {
  const region = env.AWS_REGION;

  // Don't fail server startup if SES is misconfigured; callers handle failures generically.
  if (!region) {
    return {
      name: 'ses',
      async send() {
        throw new Error('AWS_REGION is required when EMAIL_PROVIDER=ses');
      },
    };
  }

  type SesRuntime = {
    mod: SesModule;
    client: InstanceType<SesModule['SESClient']>;
  };

  const loadSes = deps?.loadSesModule ?? loadSesModule;
  let runtimePromise: Promise<SesRuntime> | undefined;

  const getRuntime = async (): Promise<SesRuntime> => {
    if (!runtimePromise) {
      runtimePromise = (async () => {
        const mod = await loadSes();
        return {
          mod,
          client: new mod.SESClient({ region }),
        };
      })();
    }
    return runtimePromise;
  };

  return {
    name: 'ses',
    async send(message) {
      if (!message.from) {
        throw new Error('EMAIL_FROM is required when EMAIL_PROVIDER=ses');
      }

      const runtime = await getRuntime();
      const { SendEmailCommand, SESServiceException } = runtime.mod;
      const body: { Text: { Data: string }; Html?: { Data: string } } = {
        Text: { Data: message.text },
      };

      if (message.html) {
        body.Html = { Data: message.html };
      }

      try {
        await runtime.client.send(
          new SendEmailCommand({
            Destination: { ToAddresses: [message.to] },
            Message: {
              Subject: { Data: sanitizeHeaderText(message.subject) },
              Body: body,
            },
            Source: formatFromHeader(message.from, message.fromName),
            ReplyToAddresses: message.replyTo ? [message.replyTo] : undefined,
          }),
        );
      } catch (err) {
        if (err instanceof SESServiceException) {
          throw new ProviderSendError('SES send failed', {
            providerErrorName: err.name,
            providerHttpStatusCode: err.$metadata?.httpStatusCode,
          });
        }

        throw err;
      }
    },
  };
}

type SendgridClient = {
  setApiKey: (apiKey: string) => void;
  send: (message: {
    to: string;
    from: string | { email: string; name: string };
    replyTo?: string;
    subject: string;
    text: string;
    html?: string;
  }) => Promise<unknown>;
};

function resolveSendgridClient(mod: unknown): SendgridClient {
  const client = ((mod as { default?: unknown }).default ?? mod) as SendgridClient;
  if (typeof client?.setApiKey !== 'function' || typeof client?.send !== 'function') {
    throw new Error('Invalid @sendgrid/mail module shape');
  }
  return client;
}

function extractProviderHttpStatusCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }

  const code = (err as { code?: unknown }).code;
  if (typeof code === 'number') {
    return code;
  }

  const responseStatusCode = (err as { response?: { statusCode?: unknown } }).response?.statusCode;
  if (typeof responseStatusCode === 'number') {
    return responseStatusCode;
  }

  return undefined;
}

function createSendgridProvider(env: Env, deps?: EmailProviderDeps): EmailProvider {
  const apiKey = env.SENDGRID_API_KEY;

  // Don't fail server startup if SendGrid is misconfigured; callers handle failures generically.
  if (!apiKey) {
    return {
      name: 'sendgrid',
      async send() {
        throw new Error('SENDGRID_API_KEY is required when EMAIL_PROVIDER=sendgrid');
      },
    };
  }

  const loadSendgrid = deps?.loadSendgridModule ?? loadSendgridModule;
  let clientPromise: Promise<SendgridClient> | undefined;

  const getClient = async (): Promise<SendgridClient> => {
    if (!clientPromise) {
      clientPromise = (async () => {
        const mod = await loadSendgrid();
        const client = resolveSendgridClient(mod);
        client.setApiKey(apiKey);
        return client;
      })();
    }

    return clientPromise;
  };

  return {
    name: 'sendgrid',
    async send(message) {
      if (!message.from) {
        throw new Error('EMAIL_FROM is required when EMAIL_PROVIDER=sendgrid');
      }

      const client = await getClient();

      const safeFromName = sanitizeHeaderText(message.fromName);
      try {
        await client.send({
          to: message.to,
          from: safeFromName ? { email: message.from, name: safeFromName } : message.from,
          replyTo: message.replyTo,
          subject: sanitizeHeaderText(message.subject),
          text: message.text,
          html: message.html,
        });
      } catch (err) {
        throw new ProviderSendError('SendGrid send failed', {
          providerErrorName: err instanceof Error ? err.name : 'UnknownError',
          providerHttpStatusCode: extractProviderHttpStatusCode(err),
        });
      }
    },
  };
}

export function toSafeErrorContext(err: unknown): Record<string, unknown> {
  if (err instanceof ProviderSendError) {
    return err.safeContext;
  }

  if (err instanceof Error) {
    return { providerErrorName: err.name };
  }

  return { providerErrorName: 'UnknownError' };
}

export function createEmailProvider(env: Env, deps?: EmailProviderDeps): EmailProvider {
  const name = resolveProviderName(env);
  switch (name) {
    case 'smtp':
      return createSmtpProvider(env, deps);
    case 'ses':
      return createSesProvider(env, deps);
    case 'sendgrid':
      return createSendgridProvider(env, deps);
    case 'disabled':
      return createDisabledProvider(env);
    default:
      throw new Error(`Unsupported EMAIL_PROVIDER: ${name}`);
  }
}
