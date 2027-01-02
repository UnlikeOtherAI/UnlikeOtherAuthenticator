import { useI18n } from './I18nProvider.js';

const STRINGS = {
  en: {
    managementTitle: 'Manage single sign-on',
    managementHint:
      'Use your personal UOA account to manage these settings. Your organisation’s provider cannot authorise these changes.',
    machineSignIn: 'Sign in to review a computer connection',
    enterpriseFactor: 'Use my existing authenticator',
  },
  cs: {
    managementTitle: 'Správa jednotného přihlášení',
    managementHint:
      'Tato nastavení spravujte osobním účtem UOA. Poskytovatel identity vaší organizace nemůže tyto změny povolit.',
    machineSignIn: 'Přihlaste se a zkontrolujte připojení počítače',
    enterpriseFactor: 'Použít stávající autentizátor',
  },
  es: {
    managementTitle: 'Gestionar el inicio de sesión único',
    managementHint:
      'Usa tu cuenta personal de UOA para gestionar esta configuración. El proveedor de tu organización no puede autorizar estos cambios.',
    machineSignIn: 'Inicia sesión para revisar una conexión',
    enterpriseFactor: 'Usar mi autenticador existente',
  },
} as const;

export type LoginExtraKey = keyof typeof STRINGS.en;

export function useLoginExtraStrings() {
  const { language } = useI18n();
  const dict = language === 'cs' ? STRINGS.cs : language === 'es' ? STRINGS.es : STRINGS.en;
  return (key: LoginExtraKey): string => dict[key];
}
