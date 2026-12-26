import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import { requireSameOriginBrowserRequest } from '../../middleware/same-origin-browser.js';
import {
  declineTeamInviteByToken,
  getTeamInviteLandingData,
} from '../../services/team-invite.service.js';
import {
  renderInviteHtml,
  renderInviteUnavailableHtml,
} from '../../services/team-invite-page.service.js';
import { resolveProductBrandName } from '../../services/product-name.service.js';
import { describeInvitation, describeInviteDestination } from '../../services/team-invite-copy.js';
import { tokenConsumeRateLimiter } from './rate-limit-keys.js';

const QuerySchema = z
  .object({
    config_url: z.string().trim().min(1).max(2048),
    token: z.string().trim().min(1).max(4096),
    redirect_url: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();

const DeclineBodySchema = z
  .object({
    token: z.string().trim().min(1).max(4096),
  })
  .strict();

export function registerAuthEmailTeamInviteRoute(app: FastifyInstance): void {
  app.get(
    '/auth/email/team-invite',
    {
      preHandler: [tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'no-store, no-cache')
        .header('Pragma', 'no-cache')
        // `strict-origin` lets native `<form method="POST">` submissions send the real same-origin
        // `Origin` header (while keeping the token query string out of Referer headers).
        .header('Referrer-Policy', 'strict-origin');
      const { token, redirect_url } = QuerySchema.parse(request.query);

      if (!request.config || !request.configUrl) {
        reply
          .header('Referrer-Policy', 'no-referrer')
          .status(400)
          .type('text/html; charset=utf-8')
          .send(renderInviteUnavailableHtml(null));
        return;
      }

      try {
        const invite = await getTeamInviteLandingData(
          {
            token,
            config: request.config,
            configUrl: request.configUrl,
          },
          { prisma: request.adminDb },
        );

        const acceptFields: Record<string, string> = { token };
        if (redirect_url) acceptFields.redirect_url = redirect_url;

        reply
          .status(200)
          .type('text/html; charset=utf-8')
          .send(
            renderInviteHtml({
              title: `Join ${invite.teamName}`,
              body: describeInvitation({
                inviterName: invite.invitedByName,
                teamName: invite.teamName,
                organisationName: invite.organisationName,
                productName: resolveProductBrandName(request.config),
              }),
              acceptForm: {
                action: buildConfigAction('/auth/email/link', request.configUrl),
                fields: acceptFields,
                label: 'Accept invitation',
              },
              declineForm: {
                action: buildConfigAction('/auth/email/team-invite/decline', request.configUrl),
                fields: { token },
                label: 'Decline',
              },
            }),
          );
      } catch (err) {
        reply
          .header('Referrer-Policy', 'no-referrer')
          .status(400)
          .type('text/html; charset=utf-8')
          .send(renderInviteUnavailableHtml(err));
      }
    },
  );

  // Read-only confirmation page so email link scanners and prefetchers issuing GET
  // requests cannot accidentally decline or burn the one-time invitation token.
  app.get(
    '/auth/email/team-invite/decline',
    {
      preHandler: [tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'no-store, no-cache')
        .header('Pragma', 'no-cache')
        .header('Referrer-Policy', 'strict-origin');
      const { token } = QuerySchema.parse(request.query);

      if (!request.config || !request.configUrl) {
        reply
          .header('Referrer-Policy', 'no-referrer')
          .status(400)
          .type('text/html; charset=utf-8')
          .send(renderInviteUnavailableHtml(null));
        return;
      }

      try {
        const invite = await getTeamInviteLandingData(
          {
            token,
            config: request.config,
            configUrl: request.configUrl,
          },
          { prisma: request.adminDb },
        );

        reply
          .status(200)
          .type('text/html; charset=utf-8')
          .send(
            renderInviteHtml({
              title: `Decline invitation to ${invite.teamName}?`,
              body:
                `Confirm that you want to decline the invitation to join ${describeInviteDestination(invite.teamName, invite.organisationName)}.`,
              declineForm: {
                action: buildConfigAction('/auth/email/team-invite/decline', request.configUrl),
                fields: { token },
                label: 'Confirm decline',
              },
            }),
          );
      } catch (err) {
        reply
          .header('Referrer-Policy', 'no-referrer')
          .status(400)
          .type('text/html; charset=utf-8')
          .send(renderInviteUnavailableHtml(err));
      }
    },
  );

  app.post(
    '/auth/email/team-invite/decline',
    {
      preHandler: [requireSameOriginBrowserRequest, tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'no-store, no-cache')
        .header('Pragma', 'no-cache')
        .header('Referrer-Policy', 'no-referrer');
      const { token } = DeclineBodySchema.parse(request.body);

      if (!request.config || !request.configUrl) {
        reply.status(400).type('text/html; charset=utf-8').send(renderInviteUnavailableHtml(null));
        return;
      }

      try {
        const invite = await declineTeamInviteByToken(
          {
            token,
            config: request.config,
            configUrl: request.configUrl,
          },
          { prisma: request.adminDb },
        );

        reply
          .status(200)
          .type('text/html; charset=utf-8')
          .send(
            renderInviteHtml({
              title: 'Invitation declined',
              body:
                `You declined the invitation to join ${describeInviteDestination(invite.teamName, invite.organisationName)}. ` +
                'Changed your mind? Ask the person who invited you to send a new one.',
            }),
          );
      } catch (err) {
        reply.status(400).type('text/html; charset=utf-8').send(renderInviteUnavailableHtml(err));
      }
    },
  );
}

function buildConfigAction(pathname: string, configUrl: string): string {
  const query = new URLSearchParams();
  query.set('config_url', configUrl);
  return `${pathname}?${query.toString()}`;
}
