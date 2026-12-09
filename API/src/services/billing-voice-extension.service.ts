import { Prisma } from '@prisma/client';
import type { BillingVoiceExtendRequestV1, BillingVoiceReservationV1 } from '@unlikeotherai/billing-statement-protocol';
import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import type { VerifiedBillingAppKey } from './billing-app-key.service.js';
import type { VoiceDependencies } from './billing-voice-quote.service.js';
import { voiceRow } from './billing-voice-dispatch.service.js';
import { lockVoiceGrant } from './billing-voice-grant.service.js';
import { publicVoiceReservation } from './billing-voice-reservation.service.js';
import { voicePolicySchema } from './billing-voice-policy.service.js';
import { runBillingSerializableTransaction } from './billing-serializable-transaction.service.js';
import { lockCreditBalance } from './billing-credit-balance-lock.service.js';
import { billingReservedMicrocredits } from './billing-credit-holds.service.js';
import { extendBudgetDispatch } from './billing-credit-budget-dispatch.service.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Extend a live call leg by a fresh quote for the extra seconds. The hold,
 * maximum duration and cost bound grow together, under the balance lock and
 * the grant and policy limits, or the booking is left exactly as it was. */
export async function extendVoice(input: { request: BillingVoiceExtendRequestV1; credential: VerifiedBillingAppKey },
  deps: Pick<VoiceDependencies, 'prisma' | 'now'>): Promise<BillingVoiceReservationV1> {
  const prisma = deps.prisma ?? getAdminPrisma();
  const body = input.request;
  const observed = await prisma.billingVoiceReservation.findUnique({ where: { dispatchId: body.dispatch_id } });
  if (!observed || observed.serviceId !== input.credential.service.id) throw new AppError('NOT_FOUND', 404);
  return runBillingSerializableTransaction(prisma, async tx => {
    // Replays are answered from the recorded extension, even after the call ends.
    const replay = async () => {
      const row = await voiceRow(tx, body, input.credential, body.request_fingerprint);
      const prior = await tx.billingVoiceReservationExtension.findUnique({ where: {
        reservationId_extensionId: { reservationId: row.id, extensionId: body.extension_id } } });
      if (prior && (prior.quoteId !== body.quote_id || prior.additionalSeconds !== body.additional_seconds)) {
        throw new AppError('BAD_REQUEST', 409, 'BILLING_VOICE_EXTENSION_CONFLICT');
      }
      return { row, prior };
    };
    if (observed.state !== 'dispatching') {
      const { row, prior } = await replay();
      if (prior) return publicVoiceReservation(row);
      throw new AppError('BAD_REQUEST', 409, 'BILLING_VOICE_EXTENSION_NOT_LIVE');
    }
    // Same lock order as claim: grant, then the call leg.
    const grant = await lockVoiceGrant(tx, { grantId: observed.grantId, product: body.product,
      credential: input.credential });
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`voice-grant:${grant.id}`}, 0))::text`);
    const { row, prior } = await replay();
    if (prior) return publicVoiceReservation(row);
    if (row.state !== 'dispatching') throw new AppError('BAD_REQUEST', 409, 'BILLING_VOICE_EXTENSION_NOT_LIVE');
    const now = deps.now?.() ?? new Date();
    const [original, quote] = await Promise.all([
      tx.billingVoiceQuote.findUniqueOrThrow({ where: { id: row.quoteId } }),
      tx.billingVoiceQuote.findUnique({ where: { id: body.quote_id } }),
    ]);
    const used = quote ? await tx.billingVoiceReservationExtension.findUnique({ where: { quoteId: quote.id } })
      ?? await tx.billingVoiceReservation.findFirst({ where: { quoteId: quote.id }, select: { id: true } }) : null;
    if (!quote || used || quote.serviceId !== row.serviceId || quote.grantId !== row.grantId ||
        quote.accountSid !== row.accountSid || quote.from !== row.from || quote.to !== row.to ||
        quote.direction !== row.direction || quote.streamEnabled !== original.streamEnabled ||
        quote.markupBps !== original.markupBps || quote.maxDurationSeconds !== body.additional_seconds ||
        quote.expiresAt <= now || canonical(quote.policyEvidence) !== canonical(original.policyEvidence)) {
      throw new AppError('BAD_REQUEST', 409, 'BILLING_VOICE_QUOTE_INVALID');
    }
    const policy = voicePolicySchema.parse(original.policyEvidence);
    const seconds = row.maxDurationSeconds + body.additional_seconds;
    if (seconds > grant.maxDurationSeconds || seconds > policy.maxDurationSeconds) {
      throw new AppError('FORBIDDEN', 403, 'BILLING_VOICE_EXTENSION_LIMIT');
    }
    await extendBudgetDispatch(tx, { dispatchId: row.dispatchId,
      rawCostBound: original.rawCostBound.plus(row.extensionRawCostBound).plus(quote.rawCostBound) });
    const balance = await lockCreditBalance(tx, row.creditAccountId);
    if (balance - await billingReservedMicrocredits(tx, row.creditAccountId) < quote.reservedMicrocredits) {
      throw new AppError('FORBIDDEN', 402, 'BILLING_VOICE_INSUFFICIENT_CREDITS');
    }
    await tx.billingVoiceReservationExtension.create({ data: { reservationId: row.id,
      extensionId: body.extension_id, quoteId: quote.id, additionalSeconds: body.additional_seconds,
      rawCostBound: quote.rawCostBound, reservedMicrocredits: quote.reservedMicrocredits } });
    return publicVoiceReservation(await tx.billingVoiceReservation.update({ where: { id: row.id }, data: {
      maxDurationSeconds: seconds,
      reservedMicrocredits: row.reservedMicrocredits + quote.reservedMicrocredits,
      extensionRawCostBound: row.extensionRawCostBound.plus(quote.rawCostBound),
    } }));
  }, 'BILLING_CREDIT_ACCOUNT_RETRY_EXHAUSTED', { timeoutMs: 30000 });
}
