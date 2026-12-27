import type { ApiFailure } from './api.js';
import type { useTranslation } from '../i18n/use-translation.js';

export function signInFeedback(t: ReturnType<typeof useTranslation>['t'], result: ApiFailure, fallback: string) {
  if (result.status === 429) {
    if (!result.retryAfter) return t('auth.wait');
    const time = new Date(Date.now() + result.retryAfter * 1000)
      .toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return t('auth.retryAt', { time });
  }
  if (result.status === 0 || result.status >= 500) return t('auth.unavailable');
  return fallback;
}
