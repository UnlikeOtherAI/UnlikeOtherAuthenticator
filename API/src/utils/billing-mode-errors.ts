import { AppError } from './errors.js';

const refusals = new Set(['BILLING_CONTEXT_REQUIRED', 'BILLING_CONTEXT_STALE',
  'BILLING_REGION_IMMUTABLE', 'STRIPE_TARIFF_PINNED', 'BILLING_TEAM_MODE_CHANGED', 'BILLING_TEAM_MODE_BLOCKED', 'BILLING_HISTORICAL_WORK_PENDING',
  'BILLING_ORGANISATION_MODES_MIXED']);

function isPrismaError(
  error: unknown,
  expectedName: 'PrismaClientKnownRequestError' | 'PrismaClientUnknownRequestError',
): error is Error & { meta?: Record<string, unknown> } {
  return (
    error instanceof Error &&
    (error.name === expectedName || error.constructor?.name === expectedName)
  );
}

/** Surface only named capture-guard refusals, never SQL or Prisma diagnostics. */
export function billingModeDatabaseRefusal(error: unknown): AppError | null {
  let message: string | undefined;
  if (isPrismaError(error, 'PrismaClientKnownRequestError') && error.meta?.code === 'P0001') {
    message = typeof error.meta.message === 'string' ? error.meta.message : undefined;
    message = message?.replace(/^ERROR:\s*/, '').split('\n')[0]?.trim();
  } else if (isPrismaError(error, 'PrismaClientUnknownRequestError')) {
    message = /PostgresError \{ code: "P0001", message: "([A-Z_]+)"/.exec(error.message)?.[1];
  }
  return message && refusals.has(message) ? new AppError('BAD_REQUEST', 409, message) : null;
}
