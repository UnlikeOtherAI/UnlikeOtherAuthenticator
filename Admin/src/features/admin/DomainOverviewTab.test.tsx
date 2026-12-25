// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainOverviewTab } from './DomainOverviewTab';
import type { Domain } from './types';
const mocks = vi.hoisted(() => ({ confirm: vi.fn(), rotate: vi.fn(), update: vi.fn() }));
vi.mock('../shell/admin-ui', () => ({ useAdminUi: () => ({ confirm: mocks.confirm }) }));
vi.mock('../../services/admin-service', () => ({ adminService: { rotateDomainSecret: mocks.rotate, updateDomain: mocks.update } }));
const domain: Domain = { id: 'example.com/app', name: 'example.com/app', label: 'Example', secretAge: '1 day', secretOld: false,
  users: 2, orgs: 1, status: 'active', twoFaPolicy: 'optional', allowedEmailDomains: [], allowedEmails: [],
  allowedRedirectUrls: [], created: '2026-10-01', hash: 'prefix…' };
afterEach(cleanup);
beforeEach(() => { mocks.confirm.mockReset(); mocks.rotate.mockReset().mockResolvedValue({ delivery_mode: 'email', email_dispatched: true }); });
function mount(section: 'overview' | 'credentials') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><MemoryRouter><DomainOverviewTab domain={domain} section={section} counts={{ organisations: 1, teams: 3, users: 2 }} /></MemoryRouter></QueryClientProvider>);
  return queryClient;
}
describe('service identity and credentials', () => {
  it('links directory counts and keeps credential controls in their own tab', () => {
    mount('overview');
    expect(screen.getByRole('link', { name: 'View 3 teams' }).getAttribute('href')).toBe('/?tab=teams');
    expect(screen.queryByRole('button', { name: /Rotate/ })).toBeNull();
    expect(screen.getByDisplayValue('Example')).toBeTruthy();
  });
  it('keeps email and one-time reveal as distinct confirmed operations for exact service identifiers', async () => {
    mount('credentials');
    await userEvent.click(screen.getByRole('button', { name: 'Rotate and email claim link' }));
    expect(mocks.rotate).not.toHaveBeenCalled();
    await mocks.confirm.mock.calls[0]?.[2]();
    await waitFor(() => expect(mocks.rotate).toHaveBeenCalledWith('example.com/app', 'email'));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(screen.getByRole('button', { name: 'Rotate and reveal once' }));
    await mocks.confirm.mock.calls[1]?.[2]();
    await waitFor(() => expect(mocks.rotate).toHaveBeenCalledWith('example.com/app', 'reveal'));
  });
  it('shows the revealed client secret until dismissed while evicting it from TanStack Query mutation cache', async () => {
    const secret = 'super-secret-rotated-domain-credential-value';
    mocks.rotate.mockResolvedValueOnce({
      domain: 'example.com/app',
      hash_prefix: 'abcd1234',
      delivery_mode: 'reveal',
      email_dispatched: false,
      credentials: {
        domain: 'example.com/app',
        client_secret: secret,
        client_hash: 'derived-hash-value',
        hash_prefix: 'abcd1234',
      },
    });
    const queryClient = mount('credentials');
    await userEvent.click(screen.getByRole('button', { name: 'Rotate and reveal once' }));
    await mocks.confirm.mock.calls[0]?.[2]();
    expect(await screen.findByText(secret)).toBeTruthy();
    await waitFor(() =>
      expect(JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state))).not.toContain(secret),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText(secret)).toBeNull();
  });
});
