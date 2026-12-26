// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PopupProvider, usePopup } from './use-popup.js';

/**
 * The signing_token cleanup already exists; the sibling bridge tokens minted by
 * /auth/callback (login_token, twofa_token, twofa_setup_token) must get the same
 * treatment once parsed, or they linger in the address bar for the whole session.
 */
let container: HTMLDivElement;
let root: Root | null;

async function mountWithSearch(
  search: string,
  options?: { initialSearch?: string; child?: React.ReactNode },
): Promise<void> {
  window.history.replaceState(window.history.state, '', `/${search}`);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <PopupProvider configUrl="" initialSearch={options?.initialSearch}>
        {options?.child ?? <div />}
      </PopupProvider>,
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = null;
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container.remove();
  window.history.replaceState(window.history.state, '', '/');
});

describe('PopupProvider — bridge tokens are stripped from the URL once parsed', () => {
  it('removes login_token with its flow', async () => {
    await mountWithSearch(
      '?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config&login_token=bridge.jwt&flow=team_chooser',
    );

    expect(window.location.search).not.toContain('login_token');
  });

  it('hydrates signing_token from #signing_token= fragment and scrubs it from the address bar', async () => {
    let observedToken: string | null = null;
    let observedView: string | null = null;
    function Probe() {
      const popup = usePopup();
      observedToken = popup.signingToken;
      observedView = popup.view;
      return null;
    }

    await mountWithSearch(
      '?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config&flow=signatures#signing_token=frag-cap-123',
      {
        initialSearch: '?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config&flow=signatures',
        child: <Probe />,
      },
    );

    expect(observedToken).toBe('frag-cap-123');
    expect(observedView).toBe('signatures');
    expect(window.location.hash).toBe('');
    expect(window.location.search).not.toContain('flow=signatures');
  });

  it('removes twofa_token and twofa_setup_token', async () => {
    await mountWithSearch('?twofa_token=twofa.jwt&twofa_setup_token=setup.jwt');

    expect(window.location.search).not.toContain('twofa_token');
    expect(window.location.search).not.toContain('twofa_setup_token');
  });

  it('leaves unrelated query params untouched', async () => {
    await mountWithSearch('?team_hint=design&twofa_token=twofa.jwt');

    const params = new URLSearchParams(window.location.search);
    expect(params.get('team_hint')).toBe('design');
    expect(params.get('twofa_token')).toBeNull();
  });

  it('strips email_token from the URL while preserving it in PopupContext state', async () => {
    let observedToken: string | null = null;
    let observedView: string | null = null;
    function Probe() {
      const popup = usePopup();
      observedToken = popup.emailToken;
      observedView = popup.view;
      return null;
    }

    await mountWithSearch('?email_token=verify-secret-123&email_token_type=PASSWORD_RESET', {
      child: <Probe />,
    });

    const params = new URLSearchParams(window.location.search);
    expect(params.get('email_token')).toBeNull();
    expect(params.get('email_token_type')).toBe('PASSWORD_RESET');
    expect(observedToken).toBe('verify-secret-123');
    expect(observedView).toBe('set-password');
  });

  it('strips bare ?token from email-link landing URLs while preserving SSR initialSearch emailToken', async () => {
    let observedToken: string | null = null;
    function Probe() {
      observedToken = usePopup().emailToken;
      return null;
    }

    await mountWithSearch('?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config&token=raw-email-secret', {
      initialSearch: '?config_url=https%3A%2F%2Fclient.example.com%2Fauth-config&email_token=raw-email-secret&email_token_type=VERIFY_EMAIL_SET_PASSWORD',
      child: <Probe />,
    });

    const params = new URLSearchParams(window.location.search);
    expect(params.get('token')).toBeNull();
    expect(params.get('config_url')).toBe('https://client.example.com/auth-config');
    expect(observedToken).toBe('raw-email-secret');
  });
});
