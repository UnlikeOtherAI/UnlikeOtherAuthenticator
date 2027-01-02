import type { FastifyInstance } from 'fastify';

import { getEnv } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { sendCachedStaticAsset } from '../../utils/static-file.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import {
  readAuthUiAsset,
  renderAuthEntrypointHtml,
  sendAuthHtml,
} from '../../services/auth-ui.service.js';
import { configFetchRateLimiter } from './rate-limit-keys.js';
import { recordAuthFunnelStep } from '../../services/auth-funnel.service.js';
import { startEnterpriseLogin } from '../../services/org-sso-entry.service.js';
import { machineEnterpriseConnection } from '../../services/machine-enterprise-entry.service.js';
import { z } from 'zod';
import { consumeSocialPreference, preferredSocialRedirect, TEAM_HINT_PATTERN }
  from '../../services/social/social-browser-preference.service.js';

// `team_hint` selects UI only, never authority. A valid hint may start the remembered provider
// and preselect a verified chooser choice; select-team's ACTIVE-membership + product policy
// remain mandatory. Invalid hints are dropped before SPA bootstrap rather than rejecting entry.

// UOA re-renders this window mid-flow (2FA, team chooser, invite and email-link continuations). Only
// a render without any of these is a product starting a flow, which is what the funnel counts.
const CONTINUATION_QUERY_KEYS = [
  'email_token',
  'enterprise_link_intent',
  'flow',
  'handoff_target',
  'invite_token',
  'login_token',
  'management_org_id',
  'request_access_status',
  'signing_token',
  'twofa_enroll_required',
  'twofa_setup_token',
  'twofa_token',
] as const;

export function isFlowStartQuery(query: unknown): boolean {
  if (!query || typeof query !== 'object') return true;
  return CONTINUATION_QUERY_KEYS.every((key) => !(key in query));
}

/**
 * Strips an invalid `team_hint` from the raw request URL before it becomes the SPA's initial
 * bootstrap state. Deliberately a no-op fast path when `team_hint` is absent or already valid, so
 * the byte-identical guarantee for `team_selection: "off"` (which never even reads the hint)
 * holds regardless of validation — this only ever rewrites the edge case being rejected.
 */
export function sanitizeTeamHintInUrl(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;

  const query = rawUrl.slice(qIdx + 1);
  if (!query.includes('team_hint')) return rawUrl;

  const params = new URLSearchParams(query);
  const hint = params.get('team_hint');
  if (hint === null || TEAM_HINT_PATTERN.test(hint)) return rawUrl;

  params.delete('team_hint');
  const rest = params.toString();
  return rest ? `${rawUrl.slice(0, qIdx)}?${rest}` : rawUrl.slice(0, qIdx);
}

/**
 * Strips internal-only SSR parameters (`handoff_target`) that must only be synthesized
 * server-side by `sendDeepLinkHandoff`, never accepted from an external browser query string.
 */
function stripExternalOnlyParams(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;

  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  if (!params.has('handoff_target')) return rawUrl;

  params.delete('handoff_target');
  const rest = params.toString();
  return rest ? `${rawUrl.slice(0, qIdx)}?${rest}` : rawUrl.slice(0, qIdx);
}

export function registerAuthAssetRoutes(app: FastifyInstance): void {
  // Serve the built Auth app Vite content-hashed assets with immutable caching,
  // strong ETag / 304 support, and in-memory pre-compressed Brotli/Gzip buffers.
  app.get('/assets/*', async (request, reply) => {
    const params = request.params as { '*': string };
    const rel = params['*'] ?? '';
    const asset = await readAuthUiAsset({
      relativePath: pathJoin('assets', rel),
    });
    sendCachedStaticAsset(request, reply, asset, 'public, max-age=31536000, immutable');
  });
}

export function registerAuthEntrypointRoute(
  app: FastifyInstance,
  options?: { includeAssets?: boolean },
): void {
  // OAuth popup entrypoint. This must start by fetching the config JWT from a URL supplied by the client.
  app.get(
    '/auth',
    {
      preHandler: [configFetchRateLimiter, configVerifier],
    },
    async (request, reply) => {
      if (!request.config || !request.configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }

      const query = z.object({ sso_intent: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
        machine_request_id: z.uuid().optional() }).passthrough().parse(request.query);
      const machineConnection = query.machine_request_id && isFlowStartQuery(query) ?
        await machineEnterpriseConnection(query.machine_request_id, request.config, request.configUrl) : undefined;
      if (query.sso_intent || machineConnection) {
        const started = await startEnterpriseLogin({ relyingIntent: query.sso_intent, connectionId: machineConnection, config: request.config,
          configUrl: request.configUrl, query: request.query });
        reply.setCookie(`uoa_sso_${started.flowId}`, started.browser, { path: '/sso', httpOnly: true,
          secure: started.cookieSecure, sameSite: started.cookieSecure ? 'none' : 'lax', expires: started.expiresAt });
        return reply.header('Cache-Control', 'no-store').redirect(started.target);
      }

      const preferred = preferredSocialRedirect({ config: request.config, configUrl: request.configUrl,
        requestUrl: request.raw.url ?? '', request });
      if (preferred) {
        consumeSocialPreference(reply);
        return reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').redirect(preferred);
      }
      const requestUrl = sanitizeTeamHintInUrl(stripExternalOnlyParams(request.raw.url ?? ''));
      const html = await renderAuthEntrypointHtml({
        config: request.config,
        configUrl: request.configUrl,
        requestUrl,
        cspNonce: reply.cspNonce?.script,
      });
      const rawQuery = request.query as Record<string, unknown> | undefined;
      if (rawQuery?.flow === 'signatures' || typeof rawQuery?.signing_token === 'string') {
        reply.header('Referrer-Policy', 'no-referrer');
      }
      const shouldRecordFunnel = request.method !== 'HEAD' && isFlowStartQuery(request.query);
      if (shouldRecordFunnel && getEnv().NODE_ENV === 'test') {
        await recordAuthFunnelStep(
          { domain: request.config.domain, step: 'flow_started', outcome: 'shown' },
          { prisma: request.adminDb },
        );
      }
      sendAuthHtml(reply, html);
      if (shouldRecordFunnel && getEnv().NODE_ENV !== 'test') {
        void recordAuthFunnelStep(
          { domain: request.config.domain, step: 'flow_started', outcome: 'shown' },
          { prisma: request.adminDb },
        ).catch(() => {});
      }
    },
  );

  if (options?.includeAssets !== false) {
    registerAuthAssetRoutes(app);
  }
}

function pathJoin(prefix: string, rest: string): string {
  const normalizedRest = rest.replace(/^\/+/, '');
  return `${prefix}/${normalizedRest}`;
}
