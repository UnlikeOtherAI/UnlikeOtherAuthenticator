import { createRequire } from 'node:module';
import type Stripe from 'stripe';

const requireFromHere = createRequire(import.meta.url);

type StripeModule = typeof Stripe & { default?: typeof Stripe };

let cachedStripe: typeof Stripe | undefined;

export function getStripeConstructor(): typeof Stripe {
  if (!cachedStripe) {
    const mod = requireFromHere('stripe') as StripeModule;
    cachedStripe = typeof mod === 'function' ? mod : mod.default!;
  }
  return cachedStripe;
}
