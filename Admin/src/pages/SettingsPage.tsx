import { Navigate, useLocation } from 'react-router';

export function SettingsPage() {
  const location = useLocation();
  return (
    <Navigate
      replace
      to={new URLSearchParams(location.search).get('tab') === 'delegations' ? '/delegations' : '/bans'}
    />
  );
}
