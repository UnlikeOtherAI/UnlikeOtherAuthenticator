import { describe, expect, it, vi } from 'vitest';

import { reconcileLocalStripeCommercialCatalog } from '../../src/services/billing-stripe-catalog-provisioning-local.service.js';
import {
  CREDIT_AUTO_TOP_UP_OPTION_SPECS,
  CREDIT_PURCHASE_CURRENCIES,
  CREDIT_TOP_UP_SPECS,
  creditFundingPolicySpec,
  DEEPWATER_PRIVACY_SPEC,
  PROVISIONED_BILLING_SERVICE_IDENTIFIERS,
} from '../../src/services/billing-stripe-catalog-provisioning-spec.js';

const services = [...PROVISIONED_BILLING_SERVICE_IDENTIFIERS].map((identifier) => ({
  id: `service_${identifier}`,
  identifier,
  name: identifier,
  active: true,
}));

const catalog = {
  stripeAccountId: 'acct_uoa',
  livemode: false,
  creditPrices: CREDIT_TOP_UP_SPECS.map((spec) => ({
    key: spec.catalogKey,
    version: spec.catalogVersion,
    stripeLookupKey: spec.stripeLookupKey,
    stripeProductId: 'prod_credits',
    stripePriceId: `price_${spec.catalogKey}`,
  })),
  recurringAddon: {
    stripeLookupKey: 'deepwater_privacy_usd_month_v1',
    stripeProductId: 'prod_privacy',
    stripePriceId: 'price_privacy',
  },
};

function emptyLocalCatalog(activeServices = services) {
  return {
    billingService: { findMany: vi.fn().mockResolvedValue(activeServices) },
    app: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'app_deepwater',
          identifier: 'deepwater-api',
          featureFlagsEnabled: true,
        },
      ]),
    },
    featureFlagDefinition: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
    },
    billingStripeAccount: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
    },
    billingCreditFundingPolicy: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    },
    billingCreditTopUpCatalog: {
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    billingCreditTopUpOffer: {
      findMany: vi.fn(),
      create: vi.fn(),
    },
    billingCreditAutoTopUpOption: {
      findMany: vi.fn(),
      create: vi.fn(),
    },
    billingRecurringAddonOffer: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    },
    billingRecurringAddonFeaturePolicy: {
      findMany: vi.fn(),
      create: vi.fn(),
    },
    billingRecurringAddonCatalog: {
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
  };
}

function completeLocalCatalog() {
  // One policy per service and purchase currency, each with its own currency's offers.
  const policies = new Map(
    services.flatMap((service) => CREDIT_PURCHASE_CURRENCIES.map((currency) => [
      `${service.id}:${currency}`,
      {
        id: `policy_${service.identifier}_${currency}`,
        serviceId: service.id,
        ...creditFundingPolicySpec(currency),
        active: true,
        deactivatedAt: null,
      },
    ])),
  );
  const offers = new Map(
    [...policies.values()].map((policy) => [
      policy.id,
      CREDIT_TOP_UP_SPECS.filter((spec) => spec.currency === policy.currency).map((spec) => ({
        id: `offer_${policy.serviceId}_${spec.key}`,
        policyId: policy.id,
        serviceId: policy.serviceId,
        key: spec.key,
        version: spec.version,
        catalogKey: spec.catalogKey,
        catalogVersion: spec.catalogVersion,
        name: spec.name,
        description: spec.description,
        paymentAmountMinor: spec.paymentAmountMinor,
        creditsReceivedMicrocredits: spec.creditsReceivedMicrocredits,
        automaticTopUpEligible: true,
        active: true,
        deactivatedAt: null,
      })),
    ]),
  );
  const deepwater = services.find((service) => service.identifier === 'deepwater');
  if (!deepwater) throw new Error('missing test service');
  const addonOffer = {
    id: 'offer_privacy',
    serviceId: deepwater.id,
    key: DEEPWATER_PRIVACY_SPEC.key,
    version: DEEPWATER_PRIVACY_SPEC.version,
    name: DEEPWATER_PRIVACY_SPEC.name,
    description: DEEPWATER_PRIVACY_SPEC.description,
    benefits: [...DEEPWATER_PRIVACY_SPEC.benefits],
    monthlyAmountMinor: DEEPWATER_PRIVACY_SPEC.monthlyAmountMinor,
    currency: DEEPWATER_PRIVACY_SPEC.currency,
    active: true,
    deactivatedAt: null,
  };
  const create = vi.fn();
  return {
    billingService: { findMany: vi.fn().mockResolvedValue(services) },
    app: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { id: 'app_deepwater', identifier: 'deepwater-api', featureFlagsEnabled: true },
        ]),
    },
    featureFlagDefinition: {
      findUnique: vi.fn().mockResolvedValue({
        defaultState: false,
        description: DEEPWATER_PRIVACY_SPEC.featureFlagDescription,
      }),
      create,
    },
    billingStripeAccount: {
      findUnique: vi.fn().mockResolvedValue({ id: 'account_1' }),
      create,
    },
    billingCreditFundingPolicy: {
      findMany: vi.fn(({ where }) => Promise.resolve([policies.get(`${where.serviceId}:${where.currency}`)])),
      create,
    },
    billingCreditTopUpCatalog: {
      findMany: vi.fn().mockResolvedValue(
        CREDIT_TOP_UP_SPECS.map((spec) => {
          const remote = catalog.creditPrices.find((price) => price.key === spec.catalogKey);
          return {
            id: `catalog_${spec.catalogKey}`,
            accountId: 'account_1',
            key: spec.catalogKey,
            version: spec.catalogVersion,
            currency: spec.currency,
            paymentAmountMinor: spec.paymentAmountMinor,
            creditsReceivedMicrocredits: spec.creditsReceivedMicrocredits,
            stripeLookupKey: spec.stripeLookupKey,
            stripeProductId: remote?.stripeProductId,
            stripePriceId: remote?.stripePriceId,
          };
        }),
      ),
      create,
      update: vi.fn(),
    },
    billingCreditTopUpOffer: {
      findMany: vi.fn(({ where }) => Promise.resolve(offers.get(where.policyId))),
      create,
    },
    billingCreditAutoTopUpOption: {
      // Every reload option of the policy's currency, each on its own refill offer.
      findMany: vi.fn(({ where }) => {
        const policy = [...policies.values()].find((candidate) => candidate.id === where.policyId);
        return Promise.resolve(CREDIT_AUTO_TOP_UP_OPTION_SPECS.filter((spec) => spec.currency === policy?.currency)
          .map((spec) => {
            const refill = offers.get(where.policyId)?.find((offer) => offer.key === spec.refillOfferKey);
            return { id: `option_${where.policyId}_${spec.key}`, policyId: where.policyId,
              serviceId: refill?.serviceId, refillOfferId: refill?.id, key: spec.key, version: spec.version,
              thresholdMicrocredits: spec.thresholdMicrocredits, thresholdAmountMinor: spec.thresholdAmountMinor,
              monthlyChargeCapMinor: spec.monthlyChargeCapMinor, active: true, deactivatedAt: null };
          }));
      }),
      create,
    },
    billingRecurringAddonOffer: {
      findMany: vi.fn().mockResolvedValue([addonOffer]),
      create,
    },
    billingRecurringAddonFeaturePolicy: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'policy_privacy',
          serviceId: deepwater.id,
          offerId: addonOffer.id,
          appId: 'app_deepwater',
          featureFlagKey: DEEPWATER_PRIVACY_SPEC.featureFlagKey,
          entitlementScope: 'TEAM',
          active: true,
        },
      ]),
      create,
    },
    billingRecurringAddonCatalog: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'catalog_privacy',
          accountId: 'account_1',
          serviceId: deepwater.id,
          offerId: addonOffer.id,
          currency: DEEPWATER_PRIVACY_SPEC.currency,
          monthlyAmountMinor: DEEPWATER_PRIVACY_SPEC.monthlyAmountMinor,
          stripeLookupKey: catalog.recurringAddon.stripeLookupKey,
          stripeProductId: catalog.recurringAddon.stripeProductId,
          stripePriceId: catalog.recurringAddon.stripePriceId,
        },
      ]),
      create,
      update: vi.fn(),
    },
  };
}

describe('local Stripe commercial catalog reconciliation', () => {
  it('plans the complete five-service catalog without writing in dry-run mode', async () => {
    const db = emptyLocalCatalog();
    const actions = await reconcileLocalStripeCommercialCatalog({
      db: db as never,
      catalog,
      write: false,
    });

    // Per service: three currency policies, fifteen offers and fifteen reload options;
    // then the account, fifteen credit catalogs and the four DeepWater rows.
    expect(actions).toHaveLength(185);
    expect(actions.every((action) => action.outcome === 'created')).toBe(true);
    expect(actions).toContainEqual({
      resource: 'credit_auto_top_up_option',
      key: 'nessie/default/v1',
      outcome: 'created',
    });
    expect(actions).toContainEqual({
      resource: 'credit_auto_top_up_option',
      key: 'docgen/default/v1',
      outcome: 'created',
    });
    expect(actions).toContainEqual({
      resource: 'credit_top_up_offer',
      key: 'nessie/credits_gbp_1000/v1',
      outcome: 'created',
    });
    expect(actions.filter((action) => action.resource === 'credit_auto_top_up_option')).toHaveLength(75);
    expect(actions).toContainEqual({ resource: 'credit_auto_top_up_option', key: 'nessie/refill_gbp_1000/v1',
      outcome: 'created' });
    expect(actions).toContainEqual({
      resource: 'recurring_addon_feature_policy',
      key: 'deepwater/privacy/team',
      outcome: 'created',
    });
    expect(db.featureFlagDefinition.create).not.toHaveBeenCalled();
    expect(db.billingStripeAccount.create).not.toHaveBeenCalled();
  });

  it('covers SalesNerd and Brewski but not DeepSignal', () => {
    expect(PROVISIONED_BILLING_SERVICE_IDENTIFIERS).toContain('salesnerd');
    expect(PROVISIONED_BILLING_SERVICE_IDENTIFIERS).toContain('brewski');
    expect(PROVISIONED_BILLING_SERVICE_IDENTIFIERS).not.toContain('deepsignal');
  });

  it('leaves an active service the catalog does not cover unprovisioned and names it', async () => {
    const db = emptyLocalCatalog([
      ...services,
      { id: 'service_deepsignal', identifier: 'deepsignal', name: 'DeepSignal', active: true },
    ]);

    const actions = await reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: false });

    expect(actions).toContainEqual({ resource: 'billing_service_not_covered', key: 'deepsignal', outcome: 'skipped',
      id: 'service_deepsignal' });
    expect(actions.some((action) => action.outcome === 'created' && action.key.startsWith('deepsignal/'))).toBe(false);
  });

  it('retires what the catalog gave an uncovered service, keeping its original USD rows', async () => {
    const db = emptyLocalCatalog([
      ...services,
      { id: 'service_deepsignal', identifier: 'deepsignal', name: 'DeepSignal', active: true },
    ]);
    const signalPolicies = [
      { id: 'policy_signal_usd', serviceId: 'service_deepsignal', currency: 'USD', version: 1, active: true },
      { id: 'policy_signal_eur', serviceId: 'service_deepsignal', currency: 'EUR', version: 1, active: true },
    ];
    db.billingCreditFundingPolicy.findMany.mockImplementation(async ({ where }) =>
      where.serviceId === 'service_deepsignal' ? signalPolicies : []);
    const offer = (policyId: string, key: string) => ({ id: `offer_${key}`, policyId, key, version: 1, active: true });
    db.billingCreditTopUpOffer.findMany.mockImplementation(async ({ where }) =>
      where.policyId === 'policy_signal_usd'
        ? ['credits_usd_10', 'credits_usd_100', 'credits_usd_1000'].map((key) => offer('policy_signal_usd', key))
        : where.policyId === 'policy_signal_eur' ? [offer('policy_signal_eur', 'credits_eur_10')] : []);
    db.billingCreditAutoTopUpOption.findMany.mockImplementation(async ({ where }) =>
      where.policyId === 'policy_signal_usd'
        ? [{ id: 'option_signal_default', policyId: 'policy_signal_usd', key: 'default', version: 1, active: true }]
        : []);
    Object.assign(db.billingCreditTopUpOffer, { update: vi.fn() });
    Object.assign(db.billingCreditFundingPolicy, { update: vi.fn() });
    Object.assign(db.billingCreditAutoTopUpOption, { update: vi.fn() });

    const planned = await reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: false });
    const signal = planned.filter((action) => action.key.startsWith('deepsignal/'));

    expect(signal).toEqual([
      { resource: 'credit_top_up_offer_kept_uncovered', key: 'deepsignal/credits_usd_10/v1', outcome: 'skipped',
        id: 'offer_credits_usd_10' },
      { resource: 'credit_top_up_offer_kept_uncovered', key: 'deepsignal/credits_usd_100/v1', outcome: 'skipped',
        id: 'offer_credits_usd_100' },
      { resource: 'credit_top_up_offer_retired', key: 'deepsignal/credits_usd_1000/v1', outcome: 'retired',
        id: 'offer_credits_usd_1000' },
      { resource: 'credit_auto_top_up_option_kept_uncovered', key: 'deepsignal/default/v1', outcome: 'skipped',
        id: 'option_signal_default' },
      { resource: 'credit_funding_policy_kept_uncovered', key: 'deepsignal/USD/v1', outcome: 'skipped',
        id: 'policy_signal_usd' },
      { resource: 'credit_top_up_offer_retired', key: 'deepsignal/credits_eur_10/v1', outcome: 'retired',
        id: 'offer_credits_eur_10' },
      { resource: 'credit_funding_policy_retired', key: 'deepsignal/EUR/v1', outcome: 'retired',
        id: 'policy_signal_eur' },
    ]);
    expect(db.billingCreditTopUpOffer.update).not.toHaveBeenCalled();

    await reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: true });
    const deactivated = (fn: { mock: { calls: Array<[{ where: { id: string } }]> } }) =>
      fn.mock.calls.map(([call]) => call.where.id);
    expect(deactivated(db.billingCreditTopUpOffer.update as never)).toEqual(['offer_credits_usd_1000', 'offer_credits_eur_10']);
    expect(deactivated(db.billingCreditFundingPolicy.update as never)).toEqual(['policy_signal_eur']);
    expect(db.billingCreditAutoTopUpOption.update).not.toHaveBeenCalled();
  });

  it('provisions the registered products and names one not yet registered', async () => {
    const db = emptyLocalCatalog(services.filter((service) => service.identifier !== 'docgen'));

    const actions = await reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: false });

    expect(actions).toContainEqual({ resource: 'billing_service_not_registered', key: 'docgen', outcome: 'skipped' });
    expect(actions.some((action) => action.key.startsWith('docgen/'))).toBe(false);
    expect(actions).toContainEqual({ resource: 'credit_funding_policy', key: 'nessie/EUR/v1', outcome: 'created' });
  });

  it('names the check that found drift and the rows it saw', async () => {
    const db = emptyLocalCatalog();
    db.billingCreditFundingPolicy.findMany.mockImplementation(async ({ where }) =>
      where.serviceId === 'service_nessie' && where.currency === 'USD'
        ? [{ id: 'policy_retired', serviceId: 'service_nessie', currency: 'USD', version: 1, active: false }]
        : []);

    await expect(reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: false }))
      .rejects.toMatchObject({ message: 'BILLING_COMMERCIAL_CATALOG_LOCAL_DRIFT', check: 'credit_policy_version_inactive',
        details: { service: 'nessie', currency: 'USD', policy_id: 'policy_retired' } });
  });

  it('is a complete no-op when every immutable row is already exact', async () => {
    const db = completeLocalCatalog();
    const actions = await reconcileLocalStripeCommercialCatalog({
      db: db as never,
      catalog,
      write: true,
    });

    // Per service: three currency policies, fifteen offers and fifteen reload options;
    // then the account, fifteen credit catalogs and the four DeepWater rows.
    expect(actions).toHaveLength(185);
    expect(actions.every((action) => action.outcome === 'no-op')).toBe(true);
    expect(db.featureFlagDefinition.create).not.toHaveBeenCalled();
    expect(db.billingCreditTopUpCatalog.update).not.toHaveBeenCalled();
    expect(db.billingRecurringAddonCatalog.update).not.toHaveBeenCalled();
  });

  it('performs only the first exact binding when both local Stripe IDs are null', async () => {
    const db = completeLocalCatalog();
    const creditRows = await db.billingCreditTopUpCatalog.findMany();
    const credit = creditRows[0];
    if (!credit) throw new Error('missing test credit catalog');
    credit.stripeProductId = null;
    credit.stripePriceId = null;
    db.billingCreditTopUpCatalog.findMany.mockResolvedValue(creditRows);
    const addonRows = await db.billingRecurringAddonCatalog.findMany();
    const addon = addonRows[0];
    if (!addon) throw new Error('missing test recurring add-on catalog');
    addon.stripeProductId = null;
    addon.stripePriceId = null;
    db.billingRecurringAddonCatalog.findMany.mockResolvedValue(addonRows);

    const actions = await reconcileLocalStripeCommercialCatalog({
      db: db as never,
      catalog,
      write: true,
    });

    expect(db.billingCreditTopUpCatalog.update).toHaveBeenCalledWith({
      where: { id: credit.id },
      data: {
        stripeProductId: catalog.creditPrices[0]?.stripeProductId,
        stripePriceId: catalog.creditPrices[0]?.stripePriceId,
      },
    });
    expect(db.billingRecurringAddonCatalog.update).toHaveBeenCalledWith({
      where: { id: addon.id },
      data: {
        stripeProductId: catalog.recurringAddon.stripeProductId,
        stripePriceId: catalog.recurringAddon.stripePriceId,
      },
    });
    expect(actions.filter((action) => action.outcome === 'created')).toHaveLength(2);
  });

  it('rejects a partial credit catalog binding instead of filling around it', async () => {
    const db = completeLocalCatalog();
    const rows = await db.billingCreditTopUpCatalog.findMany();
    const first = rows[0];
    if (!first) throw new Error('missing test credit catalog');
    first.stripeProductId = null;
    db.billingCreditTopUpCatalog.findMany.mockResolvedValue(rows);

    await expect(
      reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: true }),
    ).rejects.toThrow('BILLING_COMMERCIAL_CATALOG_LOCAL_DRIFT');

    expect(db.billingCreditTopUpCatalog.update).not.toHaveBeenCalled();
  });

  it('rejects a partial recurring add-on catalog binding instead of overwriting it', async () => {
    const db = completeLocalCatalog();
    const rows = await db.billingRecurringAddonCatalog.findMany();
    const first = rows[0];
    if (!first) throw new Error('missing test recurring add-on catalog');
    first.stripePriceId = null;
    db.billingRecurringAddonCatalog.findMany.mockResolvedValue(rows);

    await expect(
      reconcileLocalStripeCommercialCatalog({ db: db as never, catalog, write: true }),
    ).rejects.toThrow('BILLING_COMMERCIAL_CATALOG_LOCAL_DRIFT');

    expect(db.billingRecurringAddonCatalog.update).not.toHaveBeenCalled();
  });
});
