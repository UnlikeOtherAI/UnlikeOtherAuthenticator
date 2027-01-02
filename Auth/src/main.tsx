import React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';

import { App } from './App.js';
import { readLanguageConfig } from './i18n/I18nProvider.js';
import {
  getBuiltInTranslations,
  isBuiltInLanguage,
  loadBuiltInTranslations,
} from './i18n/translations/registry.js';
import { readClientBootstrap } from './utils/bootstrap.js';
import './index.css';

const MAX_INITIAL_SEARCH_LENGTH = 4096;
const DEL_CHAR_CODE = 0x7f;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === DEL_CHAR_CODE) return true;
  }
  return false;
}

function start(): void {
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing #root element');
  const rootEl = container;

  const w = window as unknown as { __UOA_INITIAL_SEARCH__?: string };
  const initialSearch = readInitialSearch(w.__UOA_INITIAL_SEARCH__);

  function mount(): void {
    const tree = (
      <React.StrictMode>
        <App initialSearch={initialSearch} />
      </React.StrictMode>
    );
    // In production, the API injects SSR markup into #root for /auth.
    // In dev (vite), #root is empty and we use a normal client render.
    if (rootEl.childNodes.length > 0) {
      hydrateRoot(rootEl, tree);
    } else {
      createRoot(rootEl).render(tree);
    }
  }

  const initialLanguage = readLanguageConfig(readClientBootstrap().config).language;
  if (isBuiltInLanguage(initialLanguage) && !getBuiltInTranslations(initialLanguage)) {
    void loadBuiltInTranslations(initialLanguage).finally(mount);
  } else {
    mount();
  }
}

function readInitialSearch(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value === '') return '';
  // When SSR injected `__UOA_INITIAL_SEARCH__`, fail closed to '' rather than returning
  // undefined (which would fall back to the unstripped `window.location.search`).
  if (value.length > MAX_INITIAL_SEARCH_LENGTH) return '';
  if (!value.startsWith('?')) return '';
  if (value.includes('#') || hasControlChar(value)) return '';

  try {
    new URLSearchParams(value);
    return value;
  } catch {
    return '';
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true });
} else {
  start();
}
