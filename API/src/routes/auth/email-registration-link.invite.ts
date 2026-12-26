import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import { requireSameOriginBrowserRequest } from '../../middleware/same-origin-browser.js';
import { recordAuthFunnelStep } from '../../services/auth-funnel.service.js';
import { renderAuthEntrypointHtml, sendAuthHtml } from '../../services/auth-ui.service.js';
import type { ClientConfig } from '../../services/config.service.js';
import { resolveEmailInviteContinuation } from '../../services/email-invite-continuation.service.js';
import { resolveProductBrandName, resolveProductName } from '../../services/product-name.service.js';
import { describeInvitation, describeInviteDestination } from '../../services/team-invite-copy.js';
import {
  renderInviteHtml,
  renderInviteUnavailableHtml,
  resolveInviteContinueUrl,
} from '../../services/team-invite-page.service.js';
import { getTeamInviteLandingData } from '../../services/team-invite.service.js';
import { AppError, isAppError } from '../../utils/errors.js';
import { buildInviteRegistrationAuthUrl } from './email-registration-link.urls.js';
import { tokenConsumeRateLimiter } from './rate-limit-keys.js';

const InviteAcceptBodySchema = z
  .object({
    token: z.string().trim().min(1).max(4096),
    redirect_url: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();

function buildConfigAction(pathname: string, configUrl: string): string {
  const query = new URLSearchParams();
  query.set('config_url', configUrl);
  return `${pathname}?${query.toString()}`;
}

/**
 * Read-only GET handling for team invitation links that carry no PKCE challenge.
 * New accounts proceed to the read-only invite registration screen; existing accounts
 * receive an explicit POST confirmation page so mail scanners/prefetchers issuing GET
 * requests can never mutate memberships or consume one-time invitation tokens.
 */
export async function handleEmailInviteGetWithoutPkce(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  token: string;
  config: ClientConfig;
  configUrl: string;
  redirectUrl?: string;
  recordLinkOpened: (outcome: string) => Promise<void>;
}): Promise<boolean> {
  const { request, reply, token, config, configUrl, redirectUrl, recordLinkOpened } = params;

  let invite: Awaited<ReturnType<typeof getTeamInviteLandingData>>;
  try {
    invite = await getTeamInviteLandingData(
      { token, configUrl, config },
      { prisma: request.adminDb },
    );
  } catch (err) {
    if (!isAppError(err)) throw err;
    if (err.message === 'INVITE_EXPIRED' || err.message === 'INVITE_INVALID') {
      await recordLinkOpened('invite');
      reply
        .header('Cache-Control', 'no-store, no-cache')
        .header('Pragma', 'no-cache')
        .header('Referrer-Policy', 'no-referrer')
        .status(400)
        .type('text/html; charset=utf-8')
        .send(renderInviteUnavailableHtml(err));
      return true;
    }
    await recordLinkOpened('missing_pkce');
    return false;
  }

  await recordLinkOpened('invite');
  const continueUrl = resolveInviteContinueUrl(config, redirectUrl);

  if (invite.tokenType === 'VERIFY_EMAIL_SET_PASSWORD') {
    const html = await renderAuthEntrypointHtml({
      config,
      configUrl,
      cspNonce: reply.cspNonce?.script,
      requestUrl: buildInviteRegistrationAuthUrl(
        configUrl,
        token,
        invite.email,
        continueUrl,
        invite.inviteName,
      ),
    });
    sendAuthHtml(reply, html);
    return true;
  }

  const acceptFields: Record<string, string> = { token };
  if (redirectUrl) acceptFields.redirect_url = redirectUrl;

  reply
    .header('Cache-Control', 'no-store, no-cache')
    .header('Pragma', 'no-cache')
    .header('Referrer-Policy', 'strict-origin')
    .status(200)
    .type('text/html; charset=utf-8')
    .send(
      renderInviteHtml({
        title: `Join ${invite.teamName}`,
        body: describeInvitation({
          inviterName: invite.invitedByName,
          teamName: invite.teamName,
          organisationName: invite.organisationName,
          productName: resolveProductBrandName(config),
        }),
        acceptForm: {
          action: buildConfigAction('/auth/email/link', configUrl),
          fields: acceptFields,
          label: 'Accept invitation',
        },
        declineForm: {
          action: buildConfigAction('/auth/email/team-invite/decline', configUrl),
          fields: { token },
          label: 'Decline',
        },
      }),
    );
  return true;
}

export function registerAuthEmailLinkPostRoute(app: FastifyInstance): void {
  app.post(
    '/auth/email/link',
    {
      preHandler: [requireSameOriginBrowserRequest, tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }

      const { token, redirect_url } = InviteAcceptBodySchema.parse(request.body);
      const continuation = await resolveEmailInviteContinuation(
        { token, configUrl, config },
        {
          inviteDeps: { prisma: request.adminDb },
          verifyDeps: { prisma: request.adminDb },
        },
      );

      await recordAuthFunnelStep(
        {
          domain: config.domain,
          step: 'email_link_opened',
          outcome: continuation.kind === 'none' ? 'missing_pkce' : 'invite',
        },
        { prisma: request.adminDb },
      );

      const continueUrl = resolveInviteContinueUrl(config, redirect_url);
      const productName = resolveProductName(config);

      if (continuation.kind === 'registration') {
        const html = await renderAuthEntrypointHtml({
          config,
          configUrl,
          cspNonce: reply.cspNonce?.script,
          requestUrl: buildInviteRegistrationAuthUrl(
            configUrl,
            token,
            continuation.email,
            continueUrl,
            continuation.inviteName,
          ),
        });
        sendAuthHtml(reply, html);
        return;
      }

      if (continuation.kind === 'accepted') {
        request.log.info('email invitation accepted via POST for an existing account without PKCE');
        const joined = describeInviteDestination(continuation.teamName, continuation.organisationName);
        const brand = resolveProductBrandName(config);
        const nextStep = brand
          ? `Sign in to ${brand} to get started.`
          : 'You can close this tab and sign in.';
        reply
          .header('Cache-Control', 'no-store, no-cache')
          .header('Pragma', 'no-cache')
          .header('Referrer-Policy', 'no-referrer')
          .status(200)
          .type('text/html; charset=utf-8')
          .send(
            renderInviteHtml({
              title: 'You’re in',
              body: continueUrl
                ? `You’ve joined ${joined}.`
                : `You’ve joined ${joined}. ${nextStep}`,
              continueUrl: resolveInviteContinueUrl(config, redirect_url, continuation),
              productName,
            }),
          );
        return;
      }

      const err = continuation.kind === 'unavailable' ? continuation.error : null;
      reply
        .header('Cache-Control', 'no-store, no-cache')
        .header('Pragma', 'no-cache')
        .header('Referrer-Policy', 'no-referrer')
        .status(400)
        .type('text/html; charset=utf-8')
        .send(renderInviteUnavailableHtml(err));
    },
  );
}
