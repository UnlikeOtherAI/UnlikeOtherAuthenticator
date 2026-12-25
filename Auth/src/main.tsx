import React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';

import { App } from './App.js';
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

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');

const w = window as unknown as { __UOA_INITIAL_SEARCH__?: string };
const initialSearch = readInitialSearch(w.__UOA_INITIAL_SEARCH__);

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

// In production, the API injects SSR markup into #root for /auth.
// In dev (vite), #root is empty and we use a normal client render.
if (container.childNodes.length > 0) {
  hydrateRoot(
    container,
    <React.StrictMode>
      <App initialSearch={initialSearch} />
    </React.StrictMode>,
  );
} else {
  createRoot(container).render(
    <React.StrictMode>
      <App initialSearch={initialSearch} />
    </React.StrictMode>,
  );
}
