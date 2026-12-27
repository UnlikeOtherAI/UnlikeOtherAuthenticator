import React from 'react';
import { usePopup } from '../../hooks/use-popup.js';
import { resolveProductName } from '../../utils/continue-url.js';

export function useSignInService() {
  const { config, configUrl } = usePopup();
  const [origin, setOrigin] = React.useState('');
  React.useEffect(() => setOrigin(window.location.origin), []);
  let url: URL;
  try {
    url = new URL(configUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const admin = url.href === origin + '/internal/admin/config';
  if (!origin && url.pathname === '/internal/admin/config') return null;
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
