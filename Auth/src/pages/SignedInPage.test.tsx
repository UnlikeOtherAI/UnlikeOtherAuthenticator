import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SignedInPage } from './SignedInPage.js';
import { PopupProvider } from '../hooks/use-popup.js';
import { I18nProvider } from '../i18n/I18nProvider.js';
import { ThemeProvider } from '../theme/ThemeProvider.js';

const TEST_CONFIG = {
  ui_theme: {
    colors: {
      bg: '#f8fafc',
      surface: '#ffffff',
      text: '#0f172a',
      muted: '#475569',
      primary: '#2563eb',
      primary_text: '#ffffff',
      border: '#e2e8f0',
      danger: '#dc2626',
      danger_text: '#ffffff',
    },
    radii: { card: '16px', button: '12px', input: '12px' },
    density: 'comfortable',
    typography: { font_family: 'sans', base_text_size: 'md' },
    button: { style: 'solid' },
    card: { style: 'bordered' },
    logo: { url: '', alt: 'Logo' },
  },
  language_config: 'en',
};

function renderSignedIn(handoffTarget: string): string {
  const search = new URLSearchParams({ handoff_target: handoffTarget }).toString();
  return renderToString(
    <ThemeProvider config={TEST_CONFIG} configUrl="">
      <I18nProvider config={TEST_CONFIG} configUrl="">
        <PopupProvider configUrl="" config={TEST_CONFIG} initialSearch={`?${search}`}>
          <SignedInPage />
        </PopupProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

describe('SignedInPage handoff target validation', () => {
  it('renders the app-launch fallback for registered custom native app schemes', () => {
    const html = renderSignedIn('kelpie://auth/callback?code=abc123&state=xyz');
    expect(html).toContain('<button');
    expect(html).not.toContain('Sign-in cancelled');
  });

  it('detects cancelled deep-link handoffs carrying an error parameter', () => {
    const html = renderSignedIn('nessie://auth/callback?error=access_denied');
    expect(html).toContain('Sign-in cancelled');
    expect(html).toContain('<button');
  });

  it('blocks dangerous and web URL schemes from launching or rendering a button', () => {
    for (const blocked of [
      'http://evil.example/phish',
      'https://evil.example/phish',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/123',
      'file:///etc/passwd',
      'intent://evil.example/#Intent;scheme=https;S.browser_fallback_url=https://evil.example;end',
      'microsoft-edge:https://evil.example',
      'ftp://evil.example/file',
    ]) {
      const html = renderSignedIn(blocked);
      expect(html).not.toContain('<button');
    }
  });

  it('ignores percent-encoded handoff%5ftarget from browser window.location.search', () => {
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: {
        search: '?config_url=https%3A%2F%2Fclient.example.com%2Fcfg&handoff%5ftarget=kelpie%3A%2F%2Fauth%2Fcallback',
        pathname: '/auth',
        hash: '',
      },
    };
    try {
      const html = renderToString(
        <ThemeProvider config={TEST_CONFIG} configUrl="">
          <I18nProvider config={TEST_CONFIG} configUrl="">
            <PopupProvider configUrl="" config={TEST_CONFIG}>
              <SignedInPage />
            </PopupProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
      expect(html).not.toContain('<button');
    } finally {
      if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
      else (globalThis as { window?: unknown }).window = previousWindow;
    }
  });

  it('handles malformed or relative handoff targets safely without crashing', () => {
    for (const invalid of ['/relative/path', '#hash-only', 'not a url']) {
      const html = renderSignedIn(invalid);
      expect(html).not.toContain('<button');
    }
  });

  it('ignores handoff_target from browser window.location.search when initialSearch is omitted', () => {
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: {
        search: '?config_url=https%3A%2F%2Fclient.example.com%2Fcfg&handoff_target=kelpie%3A%2F%2Fauth%2Fcallback',
        pathname: '/auth',
        hash: '',
      },
    };
    try {
      const html = renderToString(
        <ThemeProvider config={TEST_CONFIG} configUrl="">
          <I18nProvider config={TEST_CONFIG} configUrl="">
            <PopupProvider configUrl="" config={TEST_CONFIG}>
              <SignedInPage />
            </PopupProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
      expect(html).not.toContain('<button');
    } finally {
      if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
      else (globalThis as { window?: unknown }).window = previousWindow;
    }
  });
});
