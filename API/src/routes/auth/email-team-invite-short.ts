import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { resolveTeamInviteShortLink } from '../../services/team-invite.service.js';
import { renderInviteUnavailableHtml } from '../../services/team-invite-page.service.js';
import { tokenConsumeRateLimiter } from './rate-limit-keys.js';

const ParamsSchema = z.object({ token: z.string().trim().min(1).max(4096) });

/**
 * `GET /i/:token` — the link in an invitation email. It restores the config URL and redirect URL
 * the token's invitation was created with and forwards to `GET /auth/email/team-invite`, which
 * verifies the config and decides whether the invitation can still be used. Reading the link does
 * not consume the token, so a mail scanner that follows it leaves the invitation intact.
 */
export function registerTeamInviteShortLinkRoute(app: FastifyInstance): void {
  app.get('/i/:token', { preHandler: [tokenConsumeRateLimiter] }, async (request, reply) => {
    const parsed = ParamsSchema.safeParse(request.params);
    const target = parsed.success
      ? await resolveTeamInviteShortLink({ token: parsed.data.token }, { prisma: request.adminDb })
      : null;

    if (!parsed.success || !target) {
      reply.status(404).type('text/html; charset=utf-8').send(renderInviteUnavailableHtml(null));
      return;
    }

    const query = new URLSearchParams({ token: parsed.data.token, config_url: target.configUrl });
    if (target.redirectUrl) query.set('redirect_url', target.redirectUrl);
    reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(`/auth/email/team-invite?${query.toString()}`, 302);
  });
}
