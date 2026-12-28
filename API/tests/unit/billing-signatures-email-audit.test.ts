import type { PrismaClient } from '@prisma/client';
import nodemailer from 'nodemailer';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseEnv, type Env } from '../../src/config/env.js';
import { runAnniversarySeatCycle } from '../../src/services/billing-anniversary-seat-scheduler.service.js';
import { formatFromHeader } from '../../src/services/email.providers.js';
import {
  createEmailProvider,
  resetEmailProviderCache,
  sendRawEmail,
} from '../../src/services/email.service.js';
import {
  replaceDraftAgreementVersionPdf,
  updateDraftAgreementVersion,
} from '../../src/services/signature-agreement-lifecycle.service.js';
import { teamTelephoneNumbers } from '../../src/services/telephone-directory.service.js';

const SHARED_SECRET = 'test-shared-secret-that-is-at-least-thirty-two-bytes';
const NOW = new Date('2026-12-20T12:00:00.000Z');

function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({ NODE_ENV: 'test', SHARED_SECRET, ...overrides });
}

function decodeRfc2047FromHeader(header: string): { displayName: string; address: string; words: string[] } {
  const angleStart = header.lastIndexOf(' <');
  expect(angleStart).toBeGreaterThan(0);
  expect(header.endsWith('>')).toBe(true);
  const words = header.slice(0, angleStart).split(' ');
  const chunks = words.map((word) => {
    expect(word.length).toBeLessThanOrEqual(75);
    expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    const payload = word.slice('=?UTF-8?B?'.length, -2);
    return Buffer.from(payload, 'base64').toString('utf8');
  });
  return {
    displayName: chunks.join(''),
    address: header.slice(angleStart + 2, -1),
    words,
  };
}

async function validPdf(): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.addPage([300, 400]);
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

describe('billing, telephone, signature, and email audit regressions', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    resetEmailProviderCache();
    vi.restoreAllMocks();
  });

  it('skips Stripe account lookup when inviteId seat change has no initialSeatInvoiceId', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 1n,
      seatSubscription: {
        stripeSubscription: {
          initialSeatInvoiceId: null,
          account: { id: 'acct-row-1', stripeAccountId: 'acct_123', livemode: true },
        },
      },
    });
    const prisma = {
      billingAutomaticSeatChange: { findFirst },
    } as unknown as PrismaClient;

    await expect(runAnniversarySeatCycle({ prisma, inviteId: 'inv-1', now: () => NOW })).resolves.toBe(0);
    expect(findFirst).toHaveBeenCalledOnce();
  });

  it('filters expired actor and target accounts in teamTelephoneNumbers', async () => {
    const findMany = vi.fn().mockResolvedValue([{ userId: 'u-2', number: '+420602123456' }]);
    const result = await teamTelephoneNumbers(
      { orgId: 'org-1', teamId: 'team-1', actorUserId: 'u-1', userIds: ['u-2'] },
      { prisma: { userTelephone: { findMany } } as unknown as Pick<PrismaClient, 'userTelephone'> },
    );

    expect(result.get('u-2')).toBe('+420602123456');
    const query = findMany.mock.calls[0]?.[0] as {
      where: {
        user: {
          lifecycleStatus: string;
          OR: Array<Record<string, unknown>>;
          orgMembers: { some: { org: { members: { some: { user: { lifecycleStatus: string; OR: Array<Record<string, unknown>> } } } } } };
        };
      };
    };
    expect(query.where.user.lifecycleStatus).toBe('ACTIVE');
    expect(query.where.user.OR).toEqual([
      { accountExpiresAt: null },
      { accountExpiresAt: { gt: expect.any(Date) } },
    ]);
    expect(query.where.user.orgMembers.some.org.members.some.user).toEqual({
      lifecycleStatus: 'ACTIVE',
      OR: [{ accountExpiresAt: null }, { accountExpiresAt: { gt: expect.any(Date) } }],
    });
  });

  it('serializes updateDraftAgreementVersion on parent agreement and refuses concurrent publication', async () => {
    const agreement = { id: 'agreement-1', domain: 'example.com', updatedAt: NOW };
    const draft = {
      id: 'version-1',
      agreementId: 'agreement-1',
      version: 1,
      status: 'DRAFT',
      sourceStorageKey: 'sources/example.com/agreement-1/version-1/source.pdf',
      agreement,
    };
    const tx = {
      agreement: {
        findFirst: vi.fn().mockResolvedValue(agreement),
        update: vi.fn().mockResolvedValue(agreement),
      },
      agreementVersion: {
        findFirst: vi.fn().mockResolvedValue(draft),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      signatureAuditEvent: { create: vi.fn() },
      adminAuditLog: { create: vi.fn() },
    };
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
    };

    await expect(
      updateDraftAgreementVersion(
        {
          domain: 'example.com',
          agreementId: 'agreement-1',
          versionId: 'version-1',
          title: 'Updated title',
          signingMethod: 'CLICKWRAP',
          acceptanceStatement: 'I agree.',
          actorEmail: 'admin@example.com',
        },
        { prisma: prisma as never, now: () => NOW },
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: 'PUBLISHED_VERSION_IMMUTABLE' });

    expect(tx.agreement.update).toHaveBeenCalledWith({
      where: { id: 'agreement-1' },
      data: { updatedAt: NOW },
    });
    expect(tx.agreementVersion.updateMany).toHaveBeenCalledWith({
      where: { id: 'version-1', status: 'DRAFT' },
      data: { title: 'Updated title', signingMethod: 'CLICKWRAP', acceptanceStatement: 'I agree.' },
    });
  });

  it('cleans up uploaded PDF and returns 404 when parent agreement disappears before replace transaction', async () => {
    const draft = {
      id: 'version-1',
      agreementId: 'agreement-1',
      version: 1,
      status: 'DRAFT',
      sourceStorageKey: 'sources/example.com/agreement-1/version-1/source.pdf',
      agreement: { id: 'agreement-1', domain: 'example.com' },
    };
    const tx = {
      agreement: {
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
      },
      agreementVersion: {
        findFirst: vi.fn().mockResolvedValue(draft),
        updateMany: vi.fn(),
      },
      signatureAuditEvent: { create: vi.fn() },
      adminAuditLog: { create: vi.fn() },
    };
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
    };
    const storage = { putImmutable: vi.fn(), read: vi.fn(), deleteDraft: vi.fn() };

    await expect(
      replaceDraftAgreementVersionPdf(
        {
          domain: 'example.com',
          agreementId: 'agreement-1',
          versionId: 'version-1',
          originalFilename: 'replacement.pdf',
          sourcePdf: await validPdf(),
          actorEmail: 'admin@example.com',
        },
        {
          prisma: prisma as never,
          storage,
          scanner: { scanPdf: vi.fn() },
          env: testEnv(),
          idFactory: () => 'rep-1',
          now: () => NOW,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 404, message: 'AGREEMENT_NOT_FOUND' });

    expect(tx.agreement.update).not.toHaveBeenCalled();
    expect(storage.deleteDraft).toHaveBeenCalledWith(
      'sources/example.com/agreement-1/version-1/rep-1.pdf',
    );
  });

  it('splits long UTF-8 display names into RFC 2047 <=75-char chunks without breaking Czech diacritics', () => {
    const longCzechName = 'Ondřej Rafaj — UnlikeOtherAI s.r.o. — Platform Engineering & Security Team';
    const header = formatFromHeader('noreply@unlikeotherai.com', longCzechName);
    const decoded = decodeRfc2047FromHeader(header);

    expect(decoded.words.length).toBeGreaterThan(1);
    expect(decoded.displayName).toBe(longCzechName);
    expect(decoded.address).toBe('noreply@unlikeotherai.com');
  });

  it('preserves Czech diacritics without double-encoding across SMTP, SendGrid, and SES', async () => {
    const fromName = 'Ondřej — UnlikeOtherAI';
    const smtpSendMail = vi.fn(async () => ({ messageId: 'm1' }));
    const smtpProvider = createEmailProvider(
      testEnv({ EMAIL_PROVIDER: 'smtp', EMAIL_FROM: 'noreply@unlikeotherai.com', SMTP_HOST: 'smtp.example.com' }),
      { nodemailer: { createTransport: vi.fn(() => ({ sendMail: smtpSendMail })) } as never },
    );
    await smtpProvider.send({
      to: 'user@example.com',
      from: 'noreply@unlikeotherai.com',
      fromName,
      replyTo: 'hello@unlikeotherai.com',
      subject: 'Pozvánka od Ondřeje',
      text: 'Hello',
    });
    expect(smtpSendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: fromName, address: 'noreply@unlikeotherai.com' },
        replyTo: 'hello@unlikeotherai.com',
        subject: 'Pozvánka od Ondřeje',
      }),
    );

    const sgSend = vi.fn(async () => [{ statusCode: 202 }, {}]);
    const sgProvider = createEmailProvider(
      testEnv({ EMAIL_PROVIDER: 'sendgrid', SENDGRID_API_KEY: 'SG.key', EMAIL_FROM: 'noreply@unlikeotherai.com' }),
      { loadSendgridModule: vi.fn(async () => ({ default: { setApiKey: vi.fn(), send: sgSend } })) },
    );
    await sgProvider.send({
      to: 'user@example.com',
      from: 'noreply@unlikeotherai.com',
      fromName,
      replyTo: 'hello@unlikeotherai.com',
      subject: 'Pozvánka od Ondřeje',
      text: 'Hello',
    });
    expect(sgSend).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { email: 'noreply@unlikeotherai.com', name: fromName },
        replyTo: 'hello@unlikeotherai.com',
        subject: 'Pozvánka od Ondřeje',
      }),
    );

    class SendEmailCommand {
      readonly input: Record<string, unknown>;
      constructor(input: Record<string, unknown>) {
        this.input = input;
      }
    }
    const sesSend = vi.fn(async () => undefined);
    const sesProvider = createEmailProvider(
      testEnv({ EMAIL_PROVIDER: 'ses', AWS_REGION: 'eu-west-1', EMAIL_FROM: 'noreply@unlikeotherai.com' }),
      {
        loadSesModule: vi.fn(async () => ({
          SESClient: vi.fn(class { readonly send = sesSend; }),
          SendEmailCommand,
          SESServiceException: class extends Error {},
        })) as never,
      },
    );
    await sesProvider.send({
      to: 'user@example.com',
      from: 'noreply@unlikeotherai.com',
      fromName,
      replyTo: 'hello@unlikeotherai.com',
      subject: 'Pozvánka od Ondřeje',
      text: 'Hello',
    });
    const sentCommand = sesSend.mock.calls[0]?.[0] as SendEmailCommand;
    expect(sentCommand.input.ReplyToAddresses).toEqual(['hello@unlikeotherai.com']);
    expect(decodeRfc2047FromHeader(sentCommand.input.Source as string)).toMatchObject({
      displayName: fromName,
      address: 'noreply@unlikeotherai.com',
    });
  });

  it('falls back to EMAIL_REPLY_TO when sendRawEmail receives an empty replyTo string', async () => {
    const sendMail = vi.fn(async () => ({ messageId: 'm-raw' }));
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as never);
    process.env.NODE_ENV = 'test';
    process.env.SHARED_SECRET = SHARED_SECRET;
    process.env.EMAIL_PROVIDER = 'smtp';
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.EMAIL_FROM = 'noreply@unlikeotherai.com';
    process.env.EMAIL_REPLY_TO = 'hello@unlikeotherai.com';
    resetEmailProviderCache();

    await sendRawEmail({
      to: 'user@example.com',
      from: 'noreply@unlikeotherai.com',
      fromName: 'Ondřej',
      replyTo: '   ',
      subject: 'Hello',
      text: 'Body',
    });

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: 'Ondřej', address: 'noreply@unlikeotherai.com' },
        replyTo: 'hello@unlikeotherai.com',
      }),
    );
  });
});
