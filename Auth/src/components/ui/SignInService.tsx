import React from 'react';
import { usePopup } from '../../hooks/use-popup.js';
import { resolveProductName } from '../../utils/continue-url.js';

export function useSignInService() {
  const { config, configUrl } = usePopup();
  let url: URL | null = null;
  try {
    url = new URL(configUrl);
  } catch {
    url = null;
  }
  const isAdminConfigPath = url?.pathname === '/internal/admin/config';
  const [origin, setOrigin] = React.useState('');
  React.useEffect(() => {
    if (isAdminConfigPath) setOrigin(window.location.origin);
  }, [isAdminConfigPath]);
  if (!url) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const admin = isAdminConfigPath && url.href === origin + '/internal/admin/config';
  if (!origin && isAdminConfigPath) return null;
  const product = resolveProductName(config, '');
  const name = admin ? 'UOA Admin' : product && product !== url.hostname ? product + ' SSO' : 'SSO';
  return { name, host: url.host };
}

export function SignInService(): React.JSX.Element | null {
  const service = useSignInService();
  if (!service) return null;
  return (
    <p className="mb-2 break-words text-sm text-[var(--uoa-color-muted)]">
      <strong>{service.name}</strong> · {service.host}
    </p>
  );
}
