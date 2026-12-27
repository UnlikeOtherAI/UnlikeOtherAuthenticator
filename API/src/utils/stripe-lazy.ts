import { createRequire } from 'node:module';
import type Stripe from 'stripe';

const requireFromHere = createRequire(import.meta.url);

let cachedCjsStripe: typeof Stripe | undefined;
let cachedEsmStripePromise: Promise<typeof Stripe> | undefined;

function extractStripeCtor(mod: unknown): typeof Stripe {
  const resolved =
    typeof mod === 'function'
      ? (mod as typeof Stripe)
      : mod &&
          typeof mod === 'object' &&
          'default' in mod &&
          typeof (mod as { default?: unknown }).default === 'function'
        ? (mod as { default: typeof Stripe }).default
        : undefined;
  if (!resolved) {
    throw new Error('Failed to load Stripe constructor');
  }
  return resolved;
}

/** Synchronous lazy loader for callers that instantiate Stripe clients synchronously. */
export function getStripeConstructor(): typeof Stripe {
  if (!cachedCjsStripe) {
    cachedCjsStripe = extractStripeCtor(requireFromHere('stripe'));
  }
  return cachedCjsStripe;
}

/** Asynchronous ESM lazy loader matching standard `import Stripe from 'stripe'`. */
export function loadStripeConstructor(): Promise<typeof Stripe> {
  cachedEsmStripePromise ??= import('stripe').then((mod) => extractStripeCtor(mod));
  return cachedEsmStripePromise;
}

function matchesProviderError(error: unknown, ctor: typeof Stripe): boolean {
  return (
    error instanceof ctor.errors.StripeAuthenticationError ||
    error instanceof ctor.errors.StripePermissionError ||
    error instanceof ctor.errors.StripeConnectionError ||
    error instanceof ctor.errors.StripeAPIError ||
    error instanceof ctor.errors.StripeRateLimitError
  );
}

/**
 * Checks whether an error is a Stripe provider error across both CJS and ESM
 * module instances (avoiding the Node dual-package instanceof hazard).
 */
export async function isStripeProviderError(error: unknown): Promise<boolean> {
  if (cachedCjsStripe && matchesProviderError(error, cachedCjsStripe)) {
    return true;
  }
  const esmStripe = await loadStripeConstructor();
  return matchesProviderError(error, esmStripe);
}
