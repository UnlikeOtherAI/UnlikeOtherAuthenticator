import { PageHeader } from '../components/ui/PageHeader';
import { ConfidentialDelegationsSettings } from '../features/admin/ConfidentialDelegationsSettings';

export function DelegationsPage() {
  return (
    <>
      <PageHeader title="Delegation policies" />
      <ConfidentialDelegationsSettings />
    </>
  );
}
