import { describe, expect, it } from 'vitest';

import { budgetAlertEndpoint, crossedBudgetLevels } from
  '../../src/services/billing-credit-budget-alert.service.js';

describe('credit budget warn crossings', () => {
  it('reports the threshold and the limit only once usage reaches them', () => {
    expect(crossedBudgetLevels(0n, 100n, 80)).toEqual([]);
    expect(crossedBudgetLevels(79n, 100n, 80)).toEqual([]);
    expect(crossedBudgetLevels(80n, 100n, 80)).toEqual(['threshold']);
    expect(crossedBudgetLevels(100n, 100n, 80)).toEqual(['threshold', 'limit']);
    expect(crossedBudgetLevels(250n, 100n, 80)).toEqual(['threshold', 'limit']);
  });

  it('treats 0% and 100% thresholds as limit-only and a zero limit as any spend', () => {
    expect(crossedBudgetLevels(1n, 100n, 0)).toEqual([]);
    expect(crossedBudgetLevels(100n, 100n, 100)).toEqual(['limit']);
    expect(crossedBudgetLevels(0n, 0n, 80)).toEqual([]);
    expect(crossedBudgetLevels(1n, 0n, 80)).toEqual(['threshold', 'limit']);
  });

  it('sends alerts beside the product directory receiver and nowhere else', () => {
    const secret = 's'.repeat(32);
    expect(budgetAlertEndpoint({ domain: 'a', secret,
      url: 'https://api.nessie.works/api/auth/uoa/directory-webhook?x=1' })?.href)
      .toBe('https://api.nessie.works/api/auth/uoa/budget-alerts');
    expect(budgetAlertEndpoint({ domain: 'a', secret, url: 'https://example.com/hooks' }))
      .toBeNull();
  });
});
