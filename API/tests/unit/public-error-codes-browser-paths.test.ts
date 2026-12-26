import { describe, expect, it } from 'vitest';
import { BILLING_BROWSER_PATHS } from '@unlikeotherai/billing-statement-protocol';

import { BROWSER_BILLING_PUBLIC_PATHS } from '../../src/utils/public-error-codes.js';

describe('BROWSER_BILLING_PUBLIC_PATHS', () => {
  it('stays in exact sync with BILLING_BROWSER_PATHS from billing-statement-protocol', () => {
    expect([...BROWSER_BILLING_PUBLIC_PATHS].sort()).toEqual(
      Object.values(BILLING_BROWSER_PATHS).sort(),
    );
  });
});
