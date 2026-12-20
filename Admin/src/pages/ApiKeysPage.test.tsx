// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiKeysPage } from './ApiKeysPage';

const mocks = vi.hoisted(() => ({
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));

vi.mock('../services/admin-service', () => ({
  adminService: {
    listApiKeys: mocks.listApiKeys,
    createApiKey: mocks.createApiKey,
    revokeApiKey: mocks.revokeApiKey,
  },
}));

describe('ApiKeysPage secret handling', () => {
  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  beforeEach(() => {
    mocks.listApiKeys.mockResolvedValue([]);
  });

  it('reveals a created API key until dismissed while evicting it from TanStack Query mutation cache', async () => {
    const secret = 'uoa_admin_one_time_secret_key_value_12345';
    mocks.createApiKey.mockResolvedValueOnce({
      id: 'key-1',
      name: 'CI deploy bot',
      key_prefix: 'uoa_admin_one',
      last_used_at: null,
      expires_at: null,
      revoked_at: null,
      created_by_email: 'op@example.com',
      created_at: '2026-10-01T00:00:00.000Z',
      key: secret,
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ApiKeysPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    await user.type(screen.getByPlaceholderText('CI deploy bot'), 'CI deploy bot');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    expect(await screen.findByText(secret)).toBeTruthy();
    await waitFor(() =>
      expect(JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state))).not.toContain(secret),
    );

    await user.click(screen.getByRole('button', { name: 'I have copied my key' }));
    expect(screen.queryByText(secret)).toBeNull();
  });
});
