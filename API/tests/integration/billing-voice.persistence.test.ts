import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, type PrismaClient } from '@prisma/client';
import { createTestDb } from '../helpers/test-db.js';
import { smsPaidNumberFixture } from '../helpers/sms-paid-number-fixture.js';
import { smsAccount, smsCredential, smsIds, smsPhone } from '../helpers/sms-financial-fixture.js';
import { BillingVoiceProvider, type VoiceReceipt, type VoiceRoute } from '../../src/services/billing-voice-provider.service.js';
import { createVoiceGrant, readVoiceGrant, revokeVoiceGrant } from '../../src/services/billing-voice-grant.service.js';
import { issueVoiceQuote } from '../../src/services/billing-voice-quote.service.js';
import { reserveVoice } from '../../src/services/billing-voice-reservation.service.js';
import { claimVoice, releaseVoice } from '../../src/services/billing-voice-dispatch.service.js';
import { recordVoiceStream } from '../../src/services/billing-voice-stream.service.js';
import { reconcileVoiceStreams } from '../../src/services/billing-voice-stream-reconciliation.service.js';
import { settleVoice } from '../../src/services/billing-voice-receipt.service.js';
import { extendVoice } from '../../src/services/billing-voice-extension.service.js';

let prisma: PrismaClient;
let cleanup: () => Promise<void>;
let fixture: Awaited<ReturnType<typeof smsPaidNumberFixture>>;
const credential = { ...smsCredential, id: 'voice-runtime', purpose: 'VOICE_RUNTIME' as const };
const destination = '+420777000002';
const fingerprint = 'a'.repeat(64);
let priceAmount = '0.01';
const receipts = new Map<string, VoiceReceipt>();
class SyntheticVoice extends BillingVoiceProvider {
  override async ownedNumber() { return; }
  override async price(_route: VoiceRoute) { return { amount: priceAmount, currency: 'USD' as const, source: 'https://pricing.twilio.com/v2/Voice/Numbers/synthetic' }; }
  override async receipt(_route: VoiceRoute, sid: string): Promise<VoiceReceipt> {
    return receipts.get(sid) ?? { terminal: false, amount: null, currency: null, seconds: null, parentCallSid: null, startedAt: null };
  }
}
const policy = { version: 'synthetic', accountSid: smsAccount, region: 'us1' as const,
  expiresAt: new Date(Date.now() + 3600000).toISOString(), markupBps: 2700, billingIncrementSeconds: 60,
  minimumBilledSeconds: 60, maxDurationSeconds: 600, pricingEvidenceDigest: 'a'.repeat(64), cutoffEvidenceDigest: 'b'.repeat(64),
  featureProfile: 'connectivity_only' as const, ancillaryCharges: 'none' as const };
function deps() { return { prisma, stripe: fixture.stripe, stripeLivemode: false,
  provider: fixture.provider, voice: new SyntheticVoice(fixture.provider.configuration), policy }; }
async function grant(direction: 'inbound' | 'outbound' = 'outbound', purpose: 'agent_call' | 'human_transfer' = 'agent_call',
  maxDuration = 120) {
  return createVoiceGrant({ credential: fixture.lifecycle, actorToken: await fixture.actor('/billing/v1/voice/grants'),
    request: { product: 'nessie', organisation_id: smsIds.org, team_id: smsIds.team, user_id: smsIds.user,
      idempotency_key: randomUUID(), number_id: smsIds.number, allocation_id: 'voice-allocation', delegate_id: 'nessie-agent',
      direction, purpose, max_duration_seconds: maxDuration, max_concurrent_calls: 10, destinations: direction === 'inbound' ? [] : [destination] } }, { prisma });
}
const streamPolicy = { ...policy, featureProfile: 'media_streams_fixed' as const, ancillaryCharges: 'fixed_rate' as const,
  streamPricePerMinute: '0.0044', streamDisclosureVersion: 'stream-fixed-v1', streamBillingBasis: 'nessie_duration_rounded_minute' as const };
async function reservation(direction: 'inbound' | 'outbound' = 'outbound', streams = false) {
  const settings = streams ? { ...deps(), policy: streamPolicy } : deps();
  const consent = await grant(direction);
  const quoteBody = { product: 'nessie', grant_id: consent.id, delegate_id: consent.delegate_id,
    from: direction === 'inbound' ? destination : smsPhone, to: direction === 'inbound' ? smsPhone : destination,
    max_duration_seconds: 120, media_stream: streams };
  const quote = await issueVoiceQuote({ credential, request: quoteBody }, settings);
  const body = { ...quoteBody, ...(streams ? { stream_disclosure_version: streamPolicy.streamDisclosureVersion } : {}), dispatch_id: randomUUID(), request_fingerprint: fingerprint, quote_id: quote.id,
    conversation_id: randomUUID(), leg_id: randomUUID(), call_sid: direction === 'inbound' ? `CA${randomUUID().replaceAll('-', '')}` : null,
    parent_reservation_id: null };
  const result = await reserveVoice({ credential, request: body }, settings);
  return { consent, body, result, quote, settings };
}
const claimBody = (dispatch: string) => ({ product: 'nessie', dispatch_id: dispatch, request_fingerprint: fingerprint });
const claim = (dispatch: string) => claimVoice({ credential, request: claimBody(dispatch) }, deps());
async function finish(dispatch: string, sid: string, amount: string | null, seconds = 60) {
  receipts.set(sid, { terminal: true, amount, currency: 'USD', seconds, parentCallSid: null, startedAt: new Date() });
  return settleVoice({ credential, request: { ...claimBody(dispatch), call_sid: sid } }, deps());
}

describe.skipIf(!process.env.DATABASE_URL)('prepaid Voice call legs', () => {
  beforeAll(async () => {
    vi.stubEnv('UOA_SMS_COMMERCIAL_POLICY_VERSION', 'synthetic-policy');
    vi.stubEnv('UOA_SMS_MONTHLY_FEE_EUR', '7.25'); vi.stubEnv('UOA_SMS_MESSAGE_MARKUP_BPS', '2700');
    const db = (await createTestDb())!; prisma = db.prisma; cleanup = db.cleanup;
    fixture = await smsPaidNumberFixture(prisma);
    await prisma.$transaction(async tx => {
      // Isolated synthetic opening wallet, before any Voice activity; no real funding mutation.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw(Prisma.sql`UPDATE billing_credit_accounts SET balance_microcredits=100000000000 WHERE id=${smsIds.credit}`);
    });
    await prisma.billingAppKey.create({ data: { id: credential.id, serviceId: smsIds.service, purpose: 'VOICE_RUNTIME',
      name: 'Synthetic Voice', keyPrefix: credential.id, secretDigest: credential.id, actorIssuer: credential.actorIssuer,
      actorAudience: credential.actorAudience, actorKeyId: 'synthetic', actorPublicJwk: {} } });
  });
  afterAll(async () => { await cleanup?.(); vi.unstubAllEnvs(); });

  it('exposes only a fresh live issuer billing origin and clears it on revoke', async () => {
    const consent = await grant();
    expect(consent.billing_origin).toBeNull();
    const input = { credential, request: { product: 'nessie', grant_id: consent.id } };
    const before = Date.now();
    const read = await readVoiceGrant(input, { prisma });
    expect(read.billing_origin).toMatchObject({ subject: smsIds.user, token_version: 0,
      organisation_id: smsIds.org, team_id: smsIds.team });
    expect(Date.parse(read.billing_origin!.expires_at)).toBeGreaterThan(before);
    expect(Date.parse(read.billing_origin!.expires_at)).toBeLessThanOrEqual(Date.now() + 60_000);
    expect((await revokeVoiceGrant(input, { prisma })).billing_origin).toBeNull();
    expect((await readVoiceGrant(input, { prisma })).billing_origin).toBeNull();
  });
  it('refuses billing origin after issuer epoch, membership or original key revocation', async () => {
    const consent = await grant();
    const input = { credential, request: { product: 'nessie', grant_id: consent.id } };
    const user = await prisma.user.findUniqueOrThrow({ where: { id: smsIds.user } });
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: user.tokenVersion + 1 } });
    try { await expect(readVoiceGrant(input, { prisma })).rejects.toMatchObject({ statusCode: 401 }); }
    finally { await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: user.tokenVersion } }); }
    // An org owner remains admitted without TeamMembers. Revoke the actual
    // organisation authority instead of relying on the retired membership rule.
    const member = await prisma.orgMember.findUniqueOrThrow({ where: { orgId_userId: { orgId: smsIds.org, userId: smsIds.user } } });
    await prisma.orgMember.delete({ where: { id: member.id } });
    try { await expect(readVoiceGrant(input, { prisma })).rejects.toMatchObject({ statusCode: 403 }); }
    finally { await prisma.orgMember.create({ data: member }); }
    await prisma.billingAppKey.update({ where: { id: fixture.lifecycle.id }, data: { revokedAt: new Date() } });
    try { await expect(readVoiceGrant(input, { prisma })).rejects.toMatchObject({ statusCode: 403 }); }
    finally { await prisma.billingAppKey.update({ where: { id: fixture.lifecycle.id }, data: { revokedAt: null } }); }
    await expect(readVoiceGrant({ ...input, request: { ...input.request, product: 'other' } }, { prisma }))
      .rejects.toMatchObject({ statusCode: 404 });
  });
  it('holds the disclosed stream maximum and bills exact rounded duration only once', async () => {
    const value = await reservation('outbound', true);
    expect(value.result.reserved_credits).toBe('36.576000');
    await expect(reserveVoice({ credential, request: { ...value.body, dispatch_id: randomUUID(),
      leg_id: randomUUID(), stream_disclosure_version: 'wrong-version' } }, value.settings))
      .rejects.toMatchObject({ statusCode: 409, message: 'BILLING_VOICE_STREAM_DISCLOSURE_REQUIRED' });
    expect(value.quote.stream_tariff).toMatchObject({ price_per_minute: '0.0044', customer_price_per_minute: '0.005588',
      rounding_seconds: 60, max_streams: 1, disclosure_version: 'stream-fixed-v1' });
    await claimVoice({ credential, request: claimBody(value.body.dispatch_id) }, value.settings);
    const sid = `CA${'4'.repeat(32)}`; const start = new Date(); const stop = new Date(start.getTime() + 61000);
    const base = { ...claimBody(value.body.dispatch_id), call_sid: sid, stream_sid: `MZ${'4'.repeat(32)}`, started_at: start.toISOString() };
    const startBody = { ...base, event: 'start' as const, stopped_at: null };
    await Promise.all([1, 2].map(() => recordVoiceStream({ credential, request: startBody }, { ...deps(), now: () => stop })));
    expect(await prisma.billingVoiceStream.count({ where: { reservationId: value.result.reservation_id } })).toBe(1);
    expect((await finish(value.body.dispatch_id, sid, '0.01', 61)).state).toBe('uncertain');
    const stopBody = { ...base, event: 'stop' as const, stopped_at: stop.toISOString() };
    await recordVoiceStream({ credential, request: stopBody }, { ...deps(), now: () => stop });
    const result = await finish(value.body.dispatch_id, sid, '0.01', 61);
    expect(result).toMatchObject({ state: 'settled', consumed_credits: '23.876000' });
    expect(await finish(value.body.dispatch_id, sid, '0.01', 61)).toEqual(result);
    expect(await recordVoiceStream({ credential, request: stopBody }, { ...deps(), now: () => stop })).toEqual(result);
    await expect(recordVoiceStream({ credential, request: { ...stopBody, stopped_at: new Date(stop.getTime() + 1).toISOString() } },
      { ...deps(), now: () => stop })).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.billingCreditEntry.count({ where: { voiceReservationId: result.reservation_id } })).toBe(1);
    expect((await prisma.billingCreditEntry.findFirstOrThrow({ where: { voiceReservationId: result.reservation_id } })).sourceType)
      .toBe('voice_fixed_stream_receipt');
    await expect(prisma.billingVoiceStream.update({ where: { reservationId: result.reservation_id }, data: { fixedAmount: '0' } })).rejects.toThrow();
    const report = { product: 'nessie', account_sid: smsAccount, billing_month: start.toISOString().slice(0, 7),
      invoice: { id: randomUUID(), amount_usd: '0.009', reference: 'Synthetic stream invoice' } };
    const comparison = await reconcileVoiceStreams({ credential, request: report }, { prisma });
    expect(comparison).toMatchObject({ fixed_stream_amount_usd: '0.0088', difference_usd: '-0.0002', invoice_source: 'operator_reported' });
    expect((await prisma.billingVoiceReservation.findUniqueOrThrow({ where: { id: result.reservation_id } })).debitedMicrocredits).toBe(23876000n);
    await expect(reconcileVoiceStreams({ credential, request: { ...report, invoice: { ...report.invoice, amount_usd: '1' } } }, { prisma }))
      .rejects.toMatchObject({ statusCode: 409 });
  });
  it('keeps missing-stop and over-duration streams held, rejects reusing another call stream', async () => {
    const a = await reservation('outbound', true); const b = await reservation('outbound', true);
    await claimVoice({ credential, request: claimBody(a.body.dispatch_id) }, a.settings);
    await claimVoice({ credential, request: claimBody(b.body.dispatch_id) }, b.settings);
    const start = new Date(); const stop = new Date(start.getTime() + 121000);
    const base = { ...claimBody(a.body.dispatch_id), call_sid: `CA${'5'.repeat(32)}`, stream_sid: `MZ${'5'.repeat(32)}`,
      started_at: start.toISOString(), event: 'start' as const, stopped_at: null };
    await recordVoiceStream({ credential, request: base }, { ...deps(), now: () => stop });
    await expect(recordVoiceStream({ credential, request: { ...base, ...claimBody(b.body.dispatch_id), call_sid: `CA${'6'.repeat(32)}` } },
      { ...deps(), now: () => stop })).rejects.toMatchObject({ statusCode: 409 });
    expect((await finish(a.body.dispatch_id, base.call_sid, '0.01', 120)).state).toBe('uncertain');
    await recordVoiceStream({ credential, request: { ...base, event: 'stop', stopped_at: stop.toISOString() } }, { ...deps(), now: () => stop });
    expect((await finish(a.body.dispatch_id, base.call_sid, '0.01', 121)).state).toBe('reconciliation');
    expect(await prisma.billingCreditEntry.count({ where: { voiceReservationId: a.result.reservation_id } })).toBe(0);
    expect((await finish(b.body.dispatch_id, `CA${'6'.repeat(32)}`, '0.01', 60)).state).toBe('uncertain');
  });
  it('reserves once, claims once, settles one exact debit and preserves source bindings', async () => {
    const value = await reservation();
    expect(value.result.reserved_credits).toBe('25.400000');
    expect(await reserveVoice({ credential, request: value.body }, deps())).toEqual(value.result);
    await expect(reserveVoice({ credential, request: { ...value.body, leg_id: 'changed' } }, deps())).rejects.toMatchObject({ statusCode: 409 });
    const claims = await Promise.all([claim(value.body.dispatch_id), claim(value.body.dispatch_id)]);
    expect(claims.filter(result => result.dispatch_token)).toHaveLength(1);
    const sid = `CA${'1'.repeat(32)}`;
    expect((await finish(value.body.dispatch_id, sid, null)).state).toBe('uncertain');
    const settled = await finish(value.body.dispatch_id, sid, '0.01');
    expect(settled).toMatchObject({ state: 'settled', consumed_credits: '12.700000' });
    expect(await finish(value.body.dispatch_id, sid, '0.01')).toEqual(settled);
    expect(await prisma.billingCreditEntry.count({ where: { voiceReservationId: settled.reservation_id } })).toBe(1);
    await expect(prisma.billingVoiceReservation.update({ where: { id: settled.reservation_id }, data: { allocationId: 'other' } })).rejects.toThrow();
    await expect(finish(value.body.dispatch_id, sid, '0.02')).rejects.toMatchObject({ statusCode: 409 });
  });
  it('extends a live leg idempotently within grant, policy and wallet limits', async () => {
    const consent = await grant('outbound', 'agent_call', 300);
    const route = { product: 'nessie', grant_id: consent.id, delegate_id: consent.delegate_id,
      from: smsPhone, to: destination };
    const quote = (seconds: number) => issueVoiceQuote({ credential,
      request: { ...route, max_duration_seconds: seconds } }, deps());
    const first = await quote(60);
    const body = { ...route, max_duration_seconds: 60, dispatch_id: randomUUID(), request_fingerprint: fingerprint,
      quote_id: first.id, conversation_id: randomUUID(), leg_id: randomUUID(), call_sid: null, parent_reservation_id: null };
    const reserved = await reserveVoice({ credential, request: body }, deps());
    const extend = (extensionId: string, quoteId: string, seconds: number) => extendVoice({ credential, request: {
      ...claimBody(body.dispatch_id), extension_id: extensionId, additional_seconds: seconds, quote_id: quoteId } }, { prisma });
    const more = await quote(120);
    await expect(extend('ext-1', more.id, 120)).rejects.toMatchObject({ message: 'BILLING_VOICE_EXTENSION_NOT_LIVE' });
    await claim(body.dispatch_id);
    const extended = await extend('ext-1', more.id, 120);
    expect(extended).toMatchObject({ state: 'dispatching', max_duration_seconds: 180,
      reserved_credits: (Number(reserved.reserved_credits) + Number(more.reserved_credits)).toFixed(6) });
    expect(await extend('ext-1', more.id, 120)).toEqual(extended);
    await expect(extend('ext-1', more.id, 60)).rejects.toMatchObject({ message: 'BILLING_VOICE_EXTENSION_CONFLICT' });
    await expect(extend('ext-2', more.id, 120)).rejects.toMatchObject({ message: 'BILLING_VOICE_QUOTE_INVALID' });
    await expect(extend('ext-2', (await quote(180)).id, 180))
      .rejects.toMatchObject({ message: 'BILLING_VOICE_EXTENSION_LIMIT' });
    priceAmount = '100';
    const costly = await quote(60);
    priceAmount = '0.01';
    await expect(extend('ext-3', costly.id, 60)).rejects.toMatchObject({ statusCode: 402,
      message: 'BILLING_VOICE_INSUFFICIENT_CREDITS' });
    const row = await prisma.billingVoiceReservation.findUniqueOrThrow({ where: { id: reserved.reservation_id } });
    expect(row.maxDurationSeconds).toBe(180);
    expect(await prisma.billingVoiceReservationExtension.count({ where: { reservationId: row.id } })).toBe(1);
    expect((await prisma.billingCreditBudgetDispatch.findUniqueOrThrow({ where: { dispatchId: body.dispatch_id } }))
      .reservedMicrocredits).toBe(38_100_000n);
    await expect(prisma.billingVoiceReservation.update({ where: { id: row.id },
      data: { maxDurationSeconds: 240 } })).rejects.toThrow();
    // 170 seconds and $0.025 exceed the original 60-second, $0.01 bound but fit the extended leg.
    const settled = await finish(body.dispatch_id, `CA${randomUUID().replaceAll('-', '')}`, '0.025', 170);
    expect(settled).toMatchObject({ state: 'settled', consumed_credits: '31.750000', max_duration_seconds: 180 });
    expect(await extend('ext-1', more.id, 120)).toEqual(settled);
    await expect(extend('ext-4', (await quote(60)).id, 60))
      .rejects.toMatchObject({ message: 'BILLING_VOICE_EXTENSION_NOT_LIVE' });
  });
  it('keeps over-bound liability for reconciliation and refuses unproven release', async () => {
    const value = await reservation(); const token = (await claim(value.body.dispatch_id)).dispatch_token;
    const result = await finish(value.body.dispatch_id, `CA${'2'.repeat(32)}`, '0.03');
    expect(result.state).toBe('reconciliation');
    await expect(releaseVoice({ credential, request: { ...claimBody(value.body.dispatch_id),
      proof: 'no_provider_dispatch', dispatch_token: token } }, { prisma })).rejects.toMatchObject({ statusCode: 409 });
  });
  it('revocation blocks claim but permits financial recovery', async () => {
    const value = await reservation();
    await revokeVoiceGrant({ credential, request: { product: 'nessie', grant_id: value.consent.id } }, { prisma });
    await expect(claim(value.body.dispatch_id)).rejects.toMatchObject({ statusCode: 403 });
    expect((await releaseVoice({ credential, request: { ...claimBody(value.body.dispatch_id),
      proof: 'no_provider_dispatch', dispatch_token: null } }, { prisma })).state).toBe('released');
  });
  it('binds inbound caller evidence without a caller user principal', async () => {
    const value = await reservation('inbound');
    expect(value.body.call_sid).not.toBeNull(); await claim(value.body.dispatch_id);
    expect((await finish(value.body.dispatch_id, value.body.call_sid!, '0.01')).state).toBe('settled');
    const row = await prisma.billingVoiceReservation.findUniqueOrThrow({ where: { id: value.result.reservation_id } });
    expect(row.userId).toBe(smsIds.user); // Explicit consenting payer, never the external caller.
  });
  it('refuses mismatched policy, unauthorized destination and foreign team', async () => {
    const value = await reservation();
    await expect(issueVoiceQuote({ credential, request: { ...value.body, to: '+420777000003' } }, deps())).rejects.toMatchObject({ statusCode: 403 });
    await expect(issueVoiceQuote({ credential, request: value.body }, { ...deps(), policy: { ...policy,
      accountSid: `AC${'f'.repeat(32)}` } })).rejects.toMatchObject({ statusCode: 503 });
    await expect(createVoiceGrant({ credential: fixture.lifecycle, actorToken: await fixture.actor('/billing/v1/voice/grants'),
      request: { product: 'nessie', organisation_id: smsIds.org, team_id: 'other-team', user_id: smsIds.user,
        idempotency_key: randomUUID(), number_id: smsIds.number, allocation_id: 'x', delegate_id: 'x', direction: 'inbound',
        purpose: 'agent_call', max_duration_seconds: 60, max_concurrent_calls: 1, destinations: [] } }, { prisma })).rejects.toThrow();
  });
  it('serializes Voice holds against the canonical wallet SQL guard', async () => {
    const value = await reservation();
    const row = await prisma.billingVoiceReservation.findUniqueOrThrow({ where: { id: value.result.reservation_id } });
    await expect(prisma.billingVoiceReservation.create({ data: { ...row, id: randomUUID(), dispatchId: randomUUID(),
      legId: randomUUID(), reservedMicrocredits: 100_000_000n } })).rejects.toThrow(/insufficient|binding/);
    await expect(prisma.$executeRaw(Prisma.sql`UPDATE billing_credit_accounts SET balance_microcredits=0 WHERE id=${smsIds.credit}`)).rejects.toThrow();
  });
  it('funds a permitted transfer separately and verifies the provider parent leg', async () => {
    const parent = await reservation('inbound'); await claim(parent.body.dispatch_id);
    const consent = await grant('outbound', 'human_transfer');
    const route = { product: 'nessie', grant_id: consent.id, delegate_id: consent.delegate_id,
      from: smsPhone, to: destination, max_duration_seconds: 120 };
    const quote = await issueVoiceQuote({ credential, request: route }, deps());
    const body = { ...route, dispatch_id: randomUUID(), request_fingerprint: fingerprint, quote_id: quote.id,
      conversation_id: parent.body.conversation_id, leg_id: randomUUID(), call_sid: null,
      parent_reservation_id: parent.result.reservation_id };
    await expect(reserveVoice({ credential, request: { ...body, parent_reservation_id: null } }, deps())).rejects.toThrow();
    const child = await reserveVoice({ credential, request: body }, deps()); await claim(body.dispatch_id);
    const sid = `CA${'3'.repeat(32)}`;
    receipts.set(sid, { terminal: true, amount: '0.01', currency: 'USD', seconds: 60,
      parentCallSid: null, startedAt: new Date() });
    await expect(settleVoice({ credential, request: { ...claimBody(body.dispatch_id), call_sid: sid } }, deps())).rejects.toThrow();
    receipts.set(sid, { ...receipts.get(sid)!, parentCallSid: parent.body.call_sid });
    expect((await settleVoice({ credential, request: { ...claimBody(body.dispatch_id), call_sid: sid } }, deps())).state).toBe('settled');
    expect(child.reservation_id).not.toBe(parent.result.reservation_id);
  });
  it('admits only funded concurrent calls against the same canonical wallet', async () => {
    priceAmount = '10';
    try {
      const bodies = [];
      for (let index = 0; index < 4; index += 1) {
        const consent = await grant();
        const route = { product: 'nessie', grant_id: consent.id, delegate_id: consent.delegate_id,
          from: smsPhone, to: destination, max_duration_seconds: 120 };
        const quote = await issueVoiceQuote({ credential, request: route }, deps());
        bodies.push({ ...route, dispatch_id: randomUUID(), request_fingerprint: fingerprint, quote_id: quote.id,
          conversation_id: randomUUID(), leg_id: randomUUID(), call_sid: null, parent_reservation_id: null });
      }
      const results = await Promise.allSettled(bodies.map(request => reserveVoice({ credential, request }, deps())));
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(3);
      const denied = results.find(result => result.status === 'rejected');
      expect(denied?.status === 'rejected' ? denied.reason : null).toMatchObject({ statusCode: 402 });
    } finally { priceAmount = '0.01'; }
  });

});
