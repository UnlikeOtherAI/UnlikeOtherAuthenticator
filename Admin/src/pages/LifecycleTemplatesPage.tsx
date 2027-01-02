import { PageHeader } from '../components/ui/PageHeader';
import { LifecycleTemplatesSettings } from '../features/admin/LifecycleTemplatesSettings';

export function LifecycleTemplatesPage() {
  return (
    <>
      <PageHeader
        title="Access reason templates"
        description="Customer-facing reasons for disabling users, organisations, and teams."
      />
      <LifecycleTemplatesSettings />
    </>
  );
}
