import { useLocation, useParams, useSearchParams } from 'react-router';

import { Avatar } from '../components/ui/Avatar';
import { Badge } from '../components/ui/Badge';
import { PageHeader } from '../components/ui/PageHeader';
import { StatusBadge } from '../components/ui/Status';
import { UnderlineTabs } from '../components/ui/Tabs';
import { DomainSigningKeysSection } from '../components/sections/DomainSigningKeysSection';
import { Card } from '../components/ui/Card';
import { DomainAccessTab } from '../features/admin/DomainAccessTab';
import { DomainAgreementsTab } from '../features/admin/DomainAgreementsTab';
import { DomainEmailSection } from '../features/admin/DomainEmailSection';
import { DomainOverviewTab } from '../features/admin/DomainOverviewTab';
import {
  DomainOrganisationsTab,
  DomainTeamsTab,
  DomainUsersTab,
} from '../features/admin/DomainDirectoryTabs';
import { useDirectoryNavigation } from '../features/admin/useDirectoryNavigation';
import { useDomainQuery } from '../features/admin/admin-queries';

const DOMAIN_TABS = ['overview', 'credentials', 'organisations', 'teams', 'users', 'access', 'agreements', 'keys', 'email'] as const;
type DomainTab = (typeof DOMAIN_TABS)[number];

function isDomainTab(value: string | null): value is DomainTab {
  return value !== null && (DOMAIN_TABS as readonly string[]).includes(value);
}

export function DomainDetailPage() {
  const { domainId } = useParams();
  const location = useLocation();
  const { goBack } = useDirectoryNavigation('/domains');
  const [searchParams, setSearchParams] = useSearchParams();
  const { data, isLoading, isError, refetch } = useDomainQuery(domainId);

  const tabParam = searchParams.get('tab');
  const tab: DomainTab = isDomainTab(tabParam) ? tabParam : 'overview';

  function selectTab(next: DomainTab) {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        params.delete('q');
        params.delete('page');
        if (next === 'overview') {
          params.delete('tab');
        } else {
          params.set('tab', next);
        }
        return params;
      },
      { replace: false, state: location.state },
    );
  }

  if (isLoading) {
    return <p className="text-sm text-gray-400">Loading domain...</p>;
  }

  if (isError) return <p role="alert">Could not load service. <button onClick={() => refetch()}>Retry</button></p>;

  if (!data) {
    return <p className="text-sm text-gray-400">Domain not found.</p>;
  }

  const { domain, organisations, teams, users } = data;
  const isRegistered = domain.registered !== false;
  const activeTab: DomainTab =
    !isRegistered && (tab === 'credentials' || tab === 'agreements' || tab === 'keys' || tab === 'email')
      ? 'overview'
      : tab;

  return (
    <>
      <PageHeader
        title={domain.label || domain.name}
        description={domain.label && domain.label !== domain.name ? domain.name : ''}
        leading={<Avatar label={domain.name} shape="square" size="md" />}
        badges={
          <>
            <StatusBadge status={domain.status} />
            {domain.isInternalPlatform ? <Badge variant="blue">Platform admin</Badge> : null}
            {!isRegistered && !domain.isInternalPlatform ? <Badge variant="amber">Unregistered</Badge> : null}
          </>
        }
        onBack={goBack}
      />
      <UnderlineTabs<DomainTab>
        value={activeTab}
        onChange={selectTab}
        options={[
          { label: 'Overview', value: 'overview' },
          { label: 'Organisations', value: 'organisations' },
          { label: 'Teams', value: 'teams' },
          { label: 'Users', value: 'users' },
          { label: 'Access', value: 'access' },
          ...(isRegistered
            ? [
                { label: 'Credentials', value: 'credentials' as const },
                { label: 'Agreements', value: 'agreements' as const },
                { label: 'Signing keys', value: 'keys' as const },
                { label: 'Email', value: 'email' as const },
              ]
            : []),
        ]}
      />
      {activeTab === 'overview' || (isRegistered && activeTab === 'credentials') ? (
        <DomainOverviewTab
          domain={domain}
          section={activeTab}
          counts={{ organisations: organisations.length, teams: teams.length, users: users.length }}
        />
      ) : null}
      {activeTab === 'organisations' ? <DomainOrganisationsTab organisations={organisations} /> : null}
      {activeTab === 'teams' ? <DomainTeamsTab teams={teams} /> : null}
      {activeTab === 'users' ? <DomainUsersTab users={users} /> : null}
      {activeTab === 'access' ? <DomainAccessTab domain={domain} /> : null}
      {isRegistered && activeTab === 'agreements' ? <DomainAgreementsTab domain={domain.name} /> : null}
      {isRegistered && activeTab === 'keys' ? (
        <Card className="p-5">
          <DomainSigningKeysSection domain={domain.name} />
        </Card>
      ) : null}
      {isRegistered && activeTab === 'email' ? <DomainEmailSection domain={domain.name} /> : null}
    </>
  );
}
