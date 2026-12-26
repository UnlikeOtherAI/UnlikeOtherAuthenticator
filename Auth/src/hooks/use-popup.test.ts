import { describe, expect, it } from 'vitest';

import { parsePopupQueryParams } from './use-popup';

describe('parsePopupQueryParams', () => {
  it('keeps accepted-team navigation hints scoped to the invitation confirmation', () => {
    const hints = 'uoa_invite_org=invited-org&uoa_invite_team=invited-team';
    expect(parsePopupQueryParams(`?flow=invite_accepted&${hints}`).acceptedInvite)
      .toEqual({ orgId: 'invited-org', teamId: 'invited-team' });
    expect(parsePopupQueryParams(`?${hints}`).acceptedInvite).toBeNull();
    expect(parsePopupQueryParams('?flow=invite_accepted&uoa_invite_org=org').acceptedInvite).toBeNull();
    expect(parsePopupQueryParams('?flow=invite_accepted&uoa_invite_org=org&uoa_invite_team=https://evil.test')
      .acceptedInvite).toBeNull();
  });

  it('accepts a signing capability only with the dedicated signatures flow marker', () => {
    const parsed = parsePopupQueryParams(
      '?flow=signatures&signing_token=opaque-capability&scope=openid%20profile',
    );

    expect(parsed.signingToken).toBe('opaque-capability');
    expect(parsed.scope).toBe('openid profile');

    const fromFragment = parsePopupQueryParams(
      '?flow=signatures&scope=openid%20profile',
      '#signing_token=fragment-capability',
    );
    expect(fromFragment.signingToken).toBe('fragment-capability');
    expect(
      parsePopupQueryParams('?scope=openid', '#signing_token=unscoped-fragment').signingToken,
    ).toBeNull();
  });

  it('parses the inviter-given name as it arrived, and ignores a blank one', () => {
    const parsed = parsePopupQueryParams(
      '?invite_token=invite-capability&invite_email=invitee%40example.com&invite_name=Ada%20Lovelace',
    );
    expect(parsed.inviteName).toBe('Ada Lovelace');
    expect(parsePopupQueryParams('?invite_token=t&invite_name=%20%20').inviteName).toBeNull();
    expect(parsePopupQueryParams('?invite_token=t').inviteName).toBeNull();
  });

  it('ignores an unscoped signing_token query parameter', () => {
    expect(parsePopupQueryParams('?signing_token=opaque-capability').signingToken).toBeNull();
  });

  it('parses forced 2FA enrollment setup token', () => {
    const parsed = parsePopupQueryParams(
      '?config_url=https%3A%2F%2Fclient.example.com%2Fauth%2Fconfig&twofa_enroll_required=true&twofa_setup_token=setup.jwt',
    );

    expect(parsed.twoFaSetupToken).toBe('setup.jwt');
    expect(parsed.twoFaToken).toBeNull();
  });

  it('keeps the existing 2FA verify token separate from setup state', () => {
    const parsed = parsePopupQueryParams('?twofa_token=challenge.jwt');

    expect(parsed.twoFaToken).toBe('challenge.jwt');
    expect(parsed.twoFaSetupToken).toBeNull();
  });

  it('parses a login_token seeded alongside flow=team_chooser (social-callback bridge)', () => {
    const parsed = parsePopupQueryParams(
      '?config_url=https%3A%2F%2Fclient.example.com%2Fauth%2Fconfig&login_token=bridge.jwt&flow=team_chooser',
    );

    expect(parsed.loginToken).toBe('bridge.jwt');
  });

  it('ignores a login_token without the flow=team_chooser marker', () => {
    const parsed = parsePopupQueryParams('?login_token=bridge.jwt');

    expect(parsed.loginToken).toBeNull();
  });

  it('parses a locked-email invitation registration flow', () => {
    const parsed = parsePopupQueryParams(
      '?invite_token=invite-capability&invite_email=invitee%40example.com',
    );

    expect(parsed.inviteToken).toBe('invite-capability');
    expect(parsed.inviteEmail).toBe('invitee@example.com');
  });

  describe('prompt', () => {
    it('asks for the account chooser only for prompt=select_account', () => {
      expect(parsePopupQueryParams('?prompt=select_account').selectAccount).toBe(true);
    });

    it('ignores an absent, empty, or unsupported prompt value', () => {
      expect(parsePopupQueryParams('').selectAccount).toBe(false);
      expect(parsePopupQueryParams('?config_url=x').selectAccount).toBe(false);
      expect(parsePopupQueryParams('?prompt=login').selectAccount).toBe(false);
      expect(parsePopupQueryParams('?prompt=').selectAccount).toBe(false);
    });
  });

  // Gap-fix B Task 2 (design §11.4): team_hint deep-link/switch preselect parsing.
  describe('team_hint', () => {
    it('parses a team_hint query param', () => {
      const parsed = parsePopupQueryParams(
        '?config_url=https%3A%2F%2Fclient.example.com%2Fauth%2Fconfig&team_hint=team_abc123',
      );

      expect(parsed.teamHint).toBe('team_abc123');
    });

    it('parses a slug-shaped team_hint the same way', () => {
      const parsed = parsePopupQueryParams('?team_hint=backend-team');

      expect(parsed.teamHint).toBe('backend-team');
    });

    it('is null when team_hint is absent', () => {
      const parsed = parsePopupQueryParams('?config_url=https%3A%2F%2Fclient.example.com%2Fauth%2Fconfig');

      expect(parsed.teamHint).toBeNull();
    });

    it('is null for an empty search string', () => {
      const parsed = parsePopupQueryParams('');

      expect(parsed.teamHint).toBeNull();
    });

    it('is null for a blank team_hint value', () => {
      const parsed = parsePopupQueryParams('?team_hint=%20%20');

      expect(parsed.teamHint).toBeNull();
    });
  });
});


describe('management destination intent', () => {
  it('preserves the exact target through initial and social chooser entry', () => {
    expect(parsePopupQueryParams('?flow=organisation_management&management_org_id=org-a').managementOrgId).toBe('org-a');
    expect(parsePopupQueryParams('?flow=team_chooser&login_token=bridge&management_org_id=org-a').managementOrgId).toBe('org-a');
    expect(parsePopupQueryParams('?management_org_id=' + 'x'.repeat(101)).managementOrgId).toBeNull();
  });
});
