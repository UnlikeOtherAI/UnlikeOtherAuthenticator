// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CodeEntryPage } from './CodeEntryPage.js';

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  resend: vi.fn(),
  context: {
    pendingEmail: 'jo@example.com',
    configUrl: 'https://client.example.com/auth-config',
    redirectUrl: 'https://client.example.com/login?arrive=team',
    codeChallenge: 'challenge',
    codeChallengeMethod: 'S256',
    managementOrgId: null,
    machineRequestId: null,
    machineManagement: false,
    requestAccess: false,
    state: 'relying-party-state',
    setView: vi.fn(),
    setLoginToken: vi.fn(),
    setSessionChoices: vi.fn(),
    redirectTo: vi.fn(),
    startTwoFactorVerify: vi.fn(),
    startTwoFactorSetup: vi.fn(),
    setNotice: vi.fn(),
  },
}));
vi.mock('../hooks/use-popup.js', () => ({ usePopup: () => mocks.context }));
vi.mock('../hooks/use-theme.js', () => ({ useTheme: () => ({ classNames: {} }) }));
vi.mock('../i18n/use-translation.js', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../utils/team-actions.js', () => ({ submitVerifyCode: mocks.verify, requestSignInCode: mocks.resend }));
vi.mock('../utils/team-response.js', () => ({
  applyTeamOutcome: (outcome: { url: string }, handlers: { redirectTo: (url: string) => void }) => {
    handlers.redirectTo(outcome.url);
    return true;
  },
}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.verify.mockReset().mockResolvedValue({ kind: 'redirect', url: 'https://acme.client.example.com/team/login?code=c&state=relying-party-state' });
  mocks.resend.mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('CodeEntryPage relying-party state', () => {
  it('sends the state with the code and with a resend, so the final redirect can echo it', async () => {
    await act(async () => root.render(<CodeEntryPage />));
    const input = host.querySelector('input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, '123456');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

    expect(mocks.verify).toHaveBeenCalledTimes(1);
    expect(mocks.verify.mock.calls[0][0]).toMatchObject({ email: 'jo@example.com', state: 'relying-party-state' });

    const resend = [...host.querySelectorAll('button')].find((element) => element.type === 'button');
    await act(async () => resend?.click());
    expect(mocks.resend).toHaveBeenCalledTimes(1);
    expect(mocks.resend.mock.calls[0][0]).toMatchObject({ email: 'jo@example.com', state: 'relying-party-state' });
  });
});
