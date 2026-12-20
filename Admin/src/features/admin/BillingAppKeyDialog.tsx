import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';

import { Button } from '../../components/ui/Button';
import { FieldShell, SelectField, TextAreaField, TextField } from '../../components/ui/FormFields';
import { Modal } from '../../components/ui/Modal';
import {
  BillingAppKeyFormSchema,
  type BillingAppKeyFormValues,
  type BillingService,
  type CreatedBillingAppKey,
} from '../../schemas/billing';
import { useCreateBillingAppKeyMutation } from './billing-admin-queries';

function defaults(): BillingAppKeyFormValues {
  return {
    purpose: 'customer_lifecycle',
    name: '',
    actorIssuer: '',
    actorAudience: `${window.location.origin}/billing/v1/effective-tariff`,
    actorPublicJwkJson: '',
    checkoutReturnOrigins: '',
    expiresAt: '',
  };
}

export function BillingAppKeyDialog({
  onClose,
  onCreated,
  open,
  service,
}: {
  onClose: () => void;
  onCreated: (key: CreatedBillingAppKey) => void;
  open: boolean;
  service: BillingService;
}) {
  const create = useCreateBillingAppKeyMutation(service.id);
  const resetCreate = create.reset;
  const form = useForm<BillingAppKeyFormValues>({
    resolver: zodResolver(BillingAppKeyFormSchema),
    defaultValues: defaults(),
  });
  const purpose = form.watch('purpose');

  useEffect(() => {
    if (open) {
      form.reset(defaults());
      resetCreate?.();
    }
  }, [form, open, resetCreate]);

  useEffect(() => {
    if (purpose !== 'customer_lifecycle') {
      form.setValue('checkoutReturnOrigins', '');
    }
  }, [form, purpose]);

  async function submit(values: BillingAppKeyFormValues) {
    try {
      const created = await create.mutateAsync(values);
      create.reset?.();
      onCreated(created);
    } catch {
      /* Keep values and show the mutation error for retry. */
    }
  }

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      isPending={create.isPending}
      isDirty={form.formState.isDirty}
      title={`Issue product app key · ${service.name}`}
      widthClassName="max-w-2xl"
      footer={
        <>
          <Button
            icon="key"
            variant="primary"
            disabled={create.isPending}
            onClick={form.handleSubmit(submit)}
          >
            {create.isPending ? 'Issuing...' : 'Issue app key'}
          </Button>
        </>
      }
    >
      <form className="space-y-4" onSubmit={form.handleSubmit(submit)}>
        <FieldShell
          label="Purpose"
          hint="Choose the deployment capability."
          error={form.formState.errors.purpose?.message}
        >
          <SelectField {...form.register('purpose')} className="w-full">
            <option value="customer_lifecycle">Customer lifecycle</option>
            <option value="entitlement">Entitlement resolver</option>
            <option value="sms_runtime">SMS runtime</option>
            <option value="voice_runtime">Voice runtime</option>
            <option value="browser_runtime">Browser runtime</option>
          </SelectField>
        </FieldShell>
        <FieldShell
          label="Key name"
          hint="Name the deployment that will own this key."
          error={form.formState.errors.name?.message}
        >
          <TextField {...form.register('name')} placeholder="DeepWater production" />
        </FieldShell>
        <div className="grid gap-4 sm:grid-cols-2">
          <FieldShell
            label="Actor issuer"
            hint="Exact HTTPS origin of the product signing X-UOA-Actor."
            error={form.formState.errors.actorIssuer?.message}
          >
            <TextField
              {...form.register('actorIssuer')}
              className="font-mono"
              placeholder="https://api.deepwater.example"
            />
          </FieldShell>
          <FieldShell
            label="Actor audience"
            hint="Pinned to this UOA effective-tariff endpoint."
            error={form.formState.errors.actorAudience?.message}
          >
            <TextField {...form.register('actorAudience')} className="font-mono" readOnly />
          </FieldShell>
        </div>
        <FieldShell
          label="Actor public JWK"
          hint="Public-only RSA RS256 JWK with a stable kid. Never paste a private key."
          error={form.formState.errors.actorPublicJwkJson?.message}
        >
          <TextAreaField
            {...form.register('actorPublicJwkJson')}
            className="min-h-32 font-mono text-xs"
            placeholder='{"kty":"RSA","kid":"billing-2026-01","alg":"RS256","use":"sig","n":"...","e":"AQAB"}'
          />
        </FieldShell>
        {purpose === 'customer_lifecycle' ? (
          <FieldShell
            label="Checkout return origins"
            hint="Required HTTPS origins, one per line. Paths are added by the product at request time."
            error={form.formState.errors.checkoutReturnOrigins?.message}
          >
            <TextAreaField
              {...form.register('checkoutReturnOrigins')}
              className="min-h-20 font-mono text-xs"
              placeholder="https://app.nessie.works"
            />
          </FieldShell>
        ) : (
          <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
            {purpose === 'browser_runtime' ? 'Browser runtime keys reserve prepaid browser time and settle provider receipts.'
              : purpose === 'voice_runtime' ? 'Voice runtime keys authorize call quotes, reservations and settlement.'
              : purpose === 'sms_runtime' ? 'SMS runtime keys authorize prepaid physical dispatch and provider recovery. They cannot carry redirect origins or create Checkout/top-ups.'
              : 'Entitlement keys cannot carry redirect origins and are rejected by every Stripe lifecycle route.'}
          </div>
        )}
        <FieldShell
          label="Expiry (optional)"
          hint="Leave blank for no automatic expiry; revocation is always available."
          error={form.formState.errors.expiresAt?.message}
        >
          <TextField {...form.register('expiresAt')} type="date" />
        </FieldShell>
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
          This {purpose.replace('_', ' ')} key authenticates only {service.identifier}.{' '}
          {purpose === 'browser_runtime' ? 'Reservation requires the original payer’s signed assertion. Recovery uses the captured reservation.'
            : purpose === 'voice_runtime' ? 'Every call needs a current grant and prepaid reservation.'
            : purpose === 'sms_runtime' ? 'Every human reservation needs a fresh actor assertion; machine delegation needs a current explicit grant. Recovery remains bound to the original dispatch.'
            : 'Every request still needs a fresh, signed actor assertion binding the user, organisation, team, and product.'}
        </div>
        {create.isError ? (
          <p className="text-sm text-red-600">
            {create.error instanceof Error ? create.error.message : 'Could not issue app key.'}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
