import { cs } from './cs.js';
import { en, type Translations } from './en.js';
import { es } from './es.js';

const BUILT_IN: Record<string, Translations> = { en, cs, es };

export { en };

export function isBuiltInLanguage(language: string): boolean {
  return language === 'en' || language === 'cs' || language === 'es';
}

export function getBuiltInTranslations(language: string): Translations | null {
  return BUILT_IN[language] ?? null;
}

export function loadBuiltInTranslations(language: string): Promise<Translations | null> {
  return Promise.resolve(BUILT_IN[language] ?? null);
}
