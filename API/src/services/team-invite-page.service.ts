/**
 * Server-rendered pages for the mail-bound team-invitation journey.
 *
 * These pages are reached straight from a mailbox, before any product session
 * exists, so they are deliberately self-contained HTML rather than the themed
 * auth popup: `/auth/email/team-invite` (the accept/decline landing) and
 * `/auth/email/link` (its terminal outcomes) must look like one continuous
 * flow to the invitee.
 */
import { isAppError } from '../utils/errors.js';
import type { ClientConfig } from './config.service.js';
import { selectRedirectUrl } from './authorization-code.service.js';

export function escapeInvitePageHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * The invitation flow's terminal pages are reached from a mailbox, so the only way back into
 * the product is a link UOA puts there itself. A `redirect_url` may only become that link when
 * it is one of the config's own `redirect_urls` — an unlisted or unparseable value is dropped
 * and the page renders exactly as it did before the parameter existed, never as a redirector
 * to an attacker-chosen address.
 *
 * Only that verdict is swallowed. `selectRedirectUrl` rejecting the request is an expected
 * answer here; anything else it throws is a fault — a malformed allow-list entry, a bug in the
 * selector — and swallowing it would silently delete the Continue button from every invitation
 * on that domain with nothing in the logs to say why.
 */
export function resolveInviteContinueUrl(
  config: ClientConfig,
  requestedRedirectUrl: string | undefined,
  acceptedInvite?: { orgId: string; teamId: string },
): string | undefined {
  if (!requestedRedirectUrl?.trim()) return undefined;
  try {
    const allowed = selectRedirectUrl({
      allowedRedirectUrls: config.redirect_urls,
      requestedRedirectUrl,
    });
    const url = new URL(allowed);
    if (acceptedInvite && config.login_flow?.invitation_return_target === true
      && (url.protocol === 'https:' || url.protocol === 'http:')) {
      url.searchParams.set('uoa_invite_org', acceptedInvite.orgId);
      url.searchParams.set('uoa_invite_team', acceptedInvite.teamId);
      return url.href;
    }
    return allowed;
  } catch (err) {
    if (isAppError(err)) return undefined;
    throw err;
  }
}

export type InviteFormAction = {
  action: string;
  fields: Record<string, string>;
  label?: string;
};

function renderHiddenFields(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeInvitePageHtml(name)}" value="${escapeInvitePageHtml(value)}">`,
    )
    .join('');
}

export function renderInviteHtml(params: {
  title: string;
  body: string;
  acceptUrl?: string;
  acceptForm?: InviteFormAction;
  declineUrl?: string;
  declineForm?: InviteFormAction;
  /** Already validated against `config.redirect_urls` — see `resolveInviteContinueUrl`. */
  continueUrl?: string;
  productName?: string;
  primaryAction?: { id: string; label: string };
  /** Empty live region below the actions, filled by the page's own script. */
  statusId?: string;
}): string {
  const continueButton = params.continueUrl
    ? `<a href="${escapeInvitePageHtml(params.continueUrl)}" style="display:inline-block;padding:12px 16px;border-radius:12px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600;">Continue to ${escapeInvitePageHtml(params.productName ?? 'the app')}</a>`
    : '';
  const primaryButton = params.acceptForm
    ? `<form method="POST" action="${escapeInvitePageHtml(params.acceptForm.action)}" style="margin:0;">${renderHiddenFields(params.acceptForm.fields)}<button type="submit" style="display:inline-block;padding:12px 16px;border:0;border-radius:12px;background:#111827;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;">${escapeInvitePageHtml(params.acceptForm.label ?? 'Accept invitation')}</button></form>`
    : params.acceptUrl
      ? `<a href="${escapeInvitePageHtml(params.acceptUrl)}" style="display:inline-block;padding:12px 16px;border-radius:12px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600;">Accept invitation</a>`
      : params.primaryAction
        ? `<button id="${escapeInvitePageHtml(params.primaryAction.id)}" type="button" style="display:inline-block;padding:12px 16px;border:0;border-radius:12px;background:#111827;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;">${escapeInvitePageHtml(params.primaryAction.label)}</button>`
        : '';
  const declineButton = params.declineForm
    ? `<form method="POST" action="${escapeInvitePageHtml(params.declineForm.action)}" style="margin:0;">${renderHiddenFields(params.declineForm.fields)}<button type="submit" style="display:inline-block;padding:12px 16px;border-radius:12px;border:1px solid #d1d5db;background:#ffffff;color:#111827;font:inherit;font-weight:600;cursor:pointer;">${escapeInvitePageHtml(params.declineForm.label ?? 'Decline')}</button></form>`
    : params.declineUrl
      ? `<a href="${escapeInvitePageHtml(params.declineUrl)}" style="display:inline-block;padding:12px 16px;border-radius:12px;border:1px solid #d1d5db;color:#111827;text-decoration:none;font-weight:600;">Decline</a>`
      : '';
  const status = params.statusId
    ? `<p id="${escapeInvitePageHtml(params.statusId)}" role="status" aria-live="polite" style="margin:16px 0 0 0;font-size:16px;line-height:1.6;"></p>`
    : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeInvitePageHtml(params.title)}</title>
  </head>
  <body style="margin:0;background:#f3f4f6;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827;">
    <div style="max-width:560px;margin:48px auto;padding:24px;">
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:32px;">
        <h1 style="margin:0 0 16px 0;font-size:28px;line-height:1.2;">${escapeInvitePageHtml(params.title)}</h1>
        <p style="margin:0 0 24px 0;font-size:16px;line-height:1.6;">${escapeInvitePageHtml(params.body)}</p>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">${primaryButton}${continueButton}${declineButton}</div>${status}
      </div>
    </div>
  </body>
</html>`;
}

/**
 * An expired invitation says so because the token holder needs to know that resending is the
 * remedy. Every other unusable state stays the same invalid result, so the page does not reveal
 * whether a token was revoked, consumed, malformed, or bound to different context.
 */
export function renderInviteUnavailableHtml(err: unknown): string {
  if (isAppError(err) && err.message === 'INVITE_EXPIRED') {
    return renderInviteHtml({
      title: 'This invitation has expired',
      body: 'Ask the person who invited you to send a new one.',
    });
  }
  return renderInviteHtml({
    title: 'This invitation can’t be used',
    body:
      'It may have been used already, cancelled, or replaced by a newer invitation. ' +
      'Check your inbox for a newer email, or ask the person who invited you to send a new one.',
  });
}
