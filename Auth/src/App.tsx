import { PopupContainer } from './components/layout/PopupContainer.js';
import { I18nProvider } from './i18n/I18nProvider.js';
import {
  AccountDeletionPage,
  MachinesPage,
  OrganisationAccessPage,
  OrganisationRecoveryPage,
  ProductDeletionPage,
} from './routes/auth-pages.js';
import { ThemeProvider } from './theme/ThemeProvider.js';
import { AccessStatusContext } from './utils/access-status.js';
import { readClientBootstrap } from './utils/bootstrap.js';

export function App(props?: {
  config?: unknown;
  configUrl?: string;
  initialSearch?: string;
  initialTranslations?: Record<string, Record<string, string>>;
  accessStatusEnabled?: boolean;
  pathname?: string;
}) {
  const bootstrap = readClientBootstrap({
    serverConfig: props?.config,
    serverConfigUrl: props?.configUrl,
    serverAccessStatusEnabled: props?.accessStatusEnabled,
  });

  const pathname = props?.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');

  const deletionQuery = new URLSearchParams(props?.initialSearch ?? (typeof window === 'undefined' ? '' : window.location.search));
  const product = deletionQuery.get('product');

  return (
    <AccessStatusContext.Provider value={bootstrap.accessStatusEnabled}>
      <ThemeProvider config={bootstrap.config} configUrl={bootstrap.configUrl}>
        <I18nProvider
          config={bootstrap.config}
          configUrl={bootstrap.configUrl}
          initialTranslations={props?.initialTranslations}
        >
          {pathname === '/auth/delete-account' ? (product !== null
            ? <ProductDeletionPage product={product} rejoin={deletionQuery.get('action') === 'rejoin'} /> : <AccountDeletionPage />) : pathname === '/auth/machines' ? <MachinesPage />
            : pathname === '/auth/organisation-recovery' ? <OrganisationRecoveryPage />
            : pathname === '/auth/organisation-access' ? <OrganisationAccessPage /> : <PopupContainer
            configUrl={bootstrap.configUrl}
            config={bootstrap.config}
            initialSearch={props?.initialSearch}
          />}
        </I18nProvider>
      </ThemeProvider>
    </AccessStatusContext.Provider>
  );
}
