import { en, type Translations } from './en.js';

const loaded: Record<string, Translations> = { en };

export { en };

export function isBuiltInLanguage(language: string): boolean {
  return language === 'en' || language === 'cs' || language === 'es';
}

export function getBuiltInTranslations(language: string): Translations | null {
  return loaded[language] ?? null;
}

export async function loadBuiltInTranslations(language: string): Promise<Translations | null> {
  if (loaded[language]) return loaded[language];
  if (language === 'cs') {
    const mod = await import('./cs.js');
    loaded.cs = mod.cs;
    return mod.cs;
  }
  if (language === 'es') {
    const mod = await import('./es.js');
    loaded.es = mod.es;
    return mod.es;
  }
  return null;
}
