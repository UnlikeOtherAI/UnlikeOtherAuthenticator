// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { OnboardingPage, OnboardingProvider } from './OnboardingPage';
import { empty, onboarding, peopleFrom, type Form } from './model';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
function mount() {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <OnboardingProvider>
          <OnboardingPage />
        </OnboardingProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return user;
}
it('retains invalid input and normalises pasted emails without promotion', () => {
  const result = peopleFrom({
    ...empty,
    addresses: 'ANA@example.org, ana@example.org; ben@\nbea@example.org',
  });
  expect(result).toEqual({
    people: [
      { email: 'ana@example.org', role: 'member', orgRole: 'member' },
      { email: 'bea@example.org', role: 'member', orgRole: 'member' },
    ],
    duplicates: 1,
    addresses: 'ben@',
  });
});
it('requires an explicit destination and administrator confirmation before applying a mixed list', async () => {
  const search = vi.spyOn(onboarding, 'search').mockImplementation(async (input) => ({
    total: 1,
    items: [
      input.kind === 'organisation'
        ? {
            id: 'org',
            name: 'Design',
            domain: 'app.example.com',
            detail: 'design · app.example.com',
          }
        : { id: 'team', name: 'Planning', detail: 'Default team' },
    ],
  }));
  vi.spyOn(onboarding, 'review').mockImplementation(async (f: Form) => ({
    domain: 'app.example.com',
    revision: 'draft',
    ownerEmail: null,
    rows: f.people.map((person, i) => ({
      ...person,
      action: i === 0 ? 'add' : 'invite',
      name: null,
      warning: null,
      reason: i === 0 ? 'Add now.' : 'Invite by email.',
    })),
  }));
  const apply = vi.spyOn(onboarding, 'apply').mockResolvedValue({
    target: { orgId: 'org', teamId: 'team', added: 1, invitations: 1 },
    failed: ['b@example.org'],
  });
  const user = mount();
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  await user.click(button('Continue'));
  expect(screen.getByRole('alert').textContent).toContain('Choose');
  await user.click(screen.getByRole('radio', { name: /^User/ }));
  await user.click(button('Continue'));
  await user.click(screen.getByRole('combobox', { name: 'Organisation' }));
  await screen.findByRole('option', { name: /Design/ });
  await user.keyboard('{ArrowDown}{Enter}');
  await user.click(screen.getByRole('combobox', { name: 'Team' }));
  await user.click(await screen.findByRole('option', { name: /Planning/ }));
  expect(search.mock.calls.at(-1)?.[0].orgId).toBe('org');
  await user.click(button('Continue'));
  await user.type(screen.getByLabelText('Email addresses'), 'a@example.org,b@example.org');
  await user.click(button('Add to list'));
  await user.selectOptions(await screen.findByLabelText('Organisation role for a@example.org'), 'admin');
  await user.selectOptions(await screen.findByLabelText('Role for a@example.org'), 'admin');
  await user.click(button('Review changes'));
  await user.click(await screen.findByRole('button', { name: /Add 1 person, send 1/ }));
  expect(apply).not.toHaveBeenCalled();
  await user.click(screen.getByRole('checkbox'));
  await user.click(button(/Add 1 person, send 1/));
  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  await user.click(await screen.findByRole('button', { name: /Review failed/ }));
  expect(screen.queryByText('a@example.org')).toBeNull();
  expect(screen.getByText('b@example.org')).toBeTruthy();
});
it('allows organisation and team setup without inviting people', async () => {
  const user = mount();
  vi.spyOn(onboarding, 'search').mockImplementation(async ({ kind }) => ({
    total: 1,
    items: [
      {
        id: kind,
        name: kind === 'owner' ? 'owner@example.org' : 'app.example.org',
        detail: 'Registered',
      },
    ],
  }));
  vi.spyOn(onboarding, 'review').mockResolvedValue({
    domain: 'app.example.org',
    revision: 'r',
    ownerEmail: 'owner@example.org',
    rows: [],
  });
  const apply = vi.spyOn(onboarding, 'apply').mockResolvedValue({
    target: { orgId: 'one', teamId: 'two', added: 0, invitations: 0 },
    failed: [],
  });
  await user.click(screen.getByRole('radio', { name: /^Organisation/ }));
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await user.click(screen.getByRole('button', { name: /Create new organisation/ }));
  await user.type(screen.getByLabelText('Organisation name'), 'Partners');
  for (const name of ['Website service', 'Owner']) {
    await user.click(screen.getByRole('combobox', { name }));
    await user.click(await screen.findByRole('option'));
  }
  await user.click(screen.getByRole('radio', { name: /Also create/ }));
  await user.type(screen.getByLabelText('Team name'), 'Design');
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await user.click(screen.getByRole('button', { name: 'Continue without people' }));
  expect(apply).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Create organisation, create team' }));
  expect((await screen.findByRole('link', { name: 'Open team' })).getAttribute('href')).toEqual(
    '/organisations/one/teams/two',
  );
});
