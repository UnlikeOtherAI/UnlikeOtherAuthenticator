// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CreatedBillingAppKey } from '../../schemas/billing';
import { BillingKeyRevealDialog } from './BillingKeyRevealDialog';

function makeKey(id: string, key: string): CreatedBillingAppKey {
  return {
    id,
    purpose: 'customer_lifecycle',
    name: `Key ${id}`,
    key_prefix: `uoa_app_${id}`,
    actor_issuer: 'https://api.example.com',
    actor_audience: 'https://auth.example.com/billing/v1/effective-tariff',
    actor_key_id: 'kid-1',
    checkout_return_origins: ['https://app.example.com'],
    last_used_at: null,
    expires_at: null,
    revoked_at: null,
    created_by_email: 'op@example.com',
    created_at: '2026-10-01T00:00:00.000Z',
    key,
  };
}

describe('BillingKeyRevealDialog', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('resets the copied state when a subsequent key is revealed', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <BillingKeyRevealDialog createdKey={makeKey('1', 'uoa_app_secret_one')} onClose={vi.fn()} />,
    );
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();

    rerender(<BillingKeyRevealDialog createdKey={null} onClose={vi.fn()} />);
    rerender(
      <BillingKeyRevealDialog createdKey={makeKey('2', 'uoa_app_secret_two')} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.getByText('uoa_app_secret_two')).toBeTruthy();
  });

  it('shows a manual-copy alert when clipboard writing fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));
    render(
      <BillingKeyRevealDialog createdKey={makeKey('1', 'uoa_app_secret_fail')} onClose={vi.fn()} />,
    );
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(screen.getByRole('alert').textContent).toContain('Could not copy');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
  });

  it('ignores a delayed clipboard resolution from an earlier key', async () => {
    const user = userEvent.setup();
    let resolveFirstCopy!: () => void;
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveFirstCopy = resolve; }),
    );
    const { rerender } = render(
      <BillingKeyRevealDialog createdKey={makeKey('1', 'uoa_app_secret_old')} onClose={vi.fn()} />,
    );
    await user.click(screen.getByRole('button', { name: 'Copy' }));

    rerender(
      <BillingKeyRevealDialog createdKey={makeKey('2', 'uoa_app_secret_new')} onClose={vi.fn()} />,
    );
    resolveFirstCopy();
    await Promise.resolve();

    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
  });
});
