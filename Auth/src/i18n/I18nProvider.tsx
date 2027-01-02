import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

import {
  en,
  getBuiltInTranslations,
  isBuiltInLanguage,
  loadBuiltInTranslations,
} from './translations/registry.js';
import type { TranslationKey } from './translations/en.js';
import { loadTranslations } from './language-loader.js';

type I18nContextValue = {
  language: string;
  languages: string[];
  setLanguage: (language: string) => void;
  /** `params` fills `{token}` placeholders in the translated string (e.g. `{email}`). */
  t: (key: TranslationKey, params?: Record<string, string>) => string;
};

/** Replaces `{token}` placeholders with values from `params`; tokens without a match are left as-is. */
function interpolate(template: string, params?: Record<string, string>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, token: string) =>
    Object.prototype.hasOwnProperty.call(params, token) ? params[token] : match,
  );
}

const I18nContext = createContext<I18nContextValue | null>(null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readSelectedLanguage(config: Record<string, unknown>): string {
  const raw = config.language;
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

export function readLanguageConfig(config: unknown): { language: string; languages: string[] } {
  if (!isRecord(config)) return { language: 'en', languages: ['en'] };

  const raw = config.language_config;
  const selected = readSelectedLanguage(config);
  if (typeof raw === 'string') {
    const v = raw.trim();
    return v ? { language: v, languages: [v] } : { language: 'en', languages: ['en'] };
  }

  if (Array.isArray(raw)) {
    const langs = raw
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
    if (langs.length === 0) return { language: 'en', languages: ['en'] };

    const chosen = selected && langs.includes(selected) ? selected : (langs[0] ?? 'en');
    return { language: chosen, languages: langs };
  }

  return { language: 'en', languages: ['en'] };
}

function readInitialRemoteTranslations(
  serverInitial?: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  if (serverInitial && Object.keys(serverInitial).length > 0) return serverInitial;
  if (typeof window === 'undefined') return {};
  const raw = (window as unknown as { __UOA_INITIAL_TRANSLATIONS__?: unknown })
    .__UOA_INITIAL_TRANSLATIONS__;
  if (!isRecord(raw)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [lang, entries] of Object.entries(raw)) {
    if (!isRecord(entries)) continue;
    const dict: Record<string, string> = {};
    for (const [k, v] of Object.entries(entries)) {
      if (typeof v === 'string') dict[k] = v;
    }
    if (Object.keys(dict).length > 0) out[lang] = dict;
  }
  return out;
}

const EN_KEYS = Object.keys(en) as TranslationKey[];

export function I18nProvider(props: {
  config: unknown;
  configUrl: string;
  initialTranslations?: Record<string, Record<string, string>>;
  children: React.ReactNode;
}): React.JSX.Element {
  const initial = useMemo(() => readLanguageConfig(props.config), [props.config]);
  const [language, setLanguageState] = useState<string>(initial.language);
  const [remoteByLanguage, setRemoteByLanguage] = useState<Record<string, Record<string, string>>>(
    () => readInitialRemoteTranslations(props.initialTranslations),
  );
  const [, setBuiltInVersion] = useState(0);
  // Track languages already fetched or hydrated from SSR so a partial AI dictionary
  // never re-triggers `/i18n/:language` in an infinite loop.
  const attemptedRemoteRef = useRef<Set<string>>(
    new Set(Object.keys(readInitialRemoteTranslations(props.initialTranslations))),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const safeLanguage = initial.languages.includes(language)
      ? language
      : (initial.languages[0] ?? 'en');
    if (safeLanguage === 'en') return;

    let cancelled = false;
    void (async () => {
      let builtIn = getBuiltInTranslations(safeLanguage);
      if (!builtIn && isBuiltInLanguage(safeLanguage)) {
        builtIn = await loadBuiltInTranslations(safeLanguage);
        if (cancelled) return;
        if (builtIn) setBuiltInVersion((v) => v + 1);
      }

      if (!props.configUrl) return;
      if (attemptedRemoteRef.current.has(safeLanguage)) return;

      const needsAi =
        !builtIn ||
        EN_KEYS.some((k) => {
          const v = (builtIn as Record<string, unknown> | null)?.[k];
          return typeof v !== 'string' || !v.trim();
        });
      if (!needsAi) return;

      attemptedRemoteRef.current.add(safeLanguage);
      const loaded = await loadTranslations({ language: safeLanguage, configUrl: props.configUrl });
      if (cancelled || !loaded) return;
      setRemoteByLanguage((prev) => ({ ...prev, [safeLanguage]: loaded }));
    })();

    return () => {
      cancelled = true;
    };
  }, [initial.languages, language, props.configUrl]);

  const value = useMemo<I18nContextValue>(() => {
    const languages = initial.languages;
    const safeLanguage = languages.includes(language) ? language : (languages[0] ?? 'en');
    const remote = remoteByLanguage[safeLanguage];
    const builtIn = getBuiltInTranslations(safeLanguage) ?? en;

    return {
      language: safeLanguage,
      languages,
      setLanguage: (next) => {
        const trimmed = next.trim();
        if (!trimmed) return;
        if (!languages.includes(trimmed)) return;
        setLanguageState(trimmed);
      },
      t: (key, params) => {
        const active = remote ?? builtIn;
        const template = active[key] ?? builtIn[key] ?? en[key] ?? key;
        return interpolate(template, params);
      },
    };
  }, [initial.languages, language, remoteByLanguage]);

  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within <I18nProvider />');
  return ctx;
}
