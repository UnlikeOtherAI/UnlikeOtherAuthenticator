import { registerMachineBrowserRoutes } from './machines.js';
import { registerLifecycleStatusRoutes } from './lifecycle-status.js';
import type { FastifyInstance } from 'fastify';
import { registerSessionBrokerRoutes } from './session-broker.js';
import { registerDebugLoginRoutes } from './debug-login.js';
import { registerAccountDeletionRequestRoutes } from './account-deletion-request.js';
import { registerActionVerificationRoutes } from './action-verification.js';

import { registerAuthEmailResetPasswordRoute } from './email-reset-password.js';
import { registerAuthEmailRegistrationLinkRoute } from './email-registration-link.js';
import { registerAuthEmailTeamInviteRoute } from './email-team-invite.js';
import { registerAuthEmailTeamInviteOpenRoute } from './email-team-invite-open.js';
import { registerTeamInviteShortLinkRoute } from './email-team-invite-short.js';
import { registerAuthEmailTwoFaResetRoute } from './email-twofa-reset.js';
import { registerAuthEntrypointRoute } from './entrypoint.js';
import { registerAuthLoginRoute } from './login.js';
import { registerAccountRenewalRoute } from './account-renewal.js';
import { registerAuthDomainMappingRoute } from './domain-mapping.js';
import { registerAuthRevokeRoute } from './revoke.js';
import { registerAuthRegisterRoute } from './register.js';
import { registerAuthResetPasswordRoutes } from './reset-password.js';
import { registerAuthSelectTeamRoute } from './auth-select-team.js';
import { registerAuthCreateTeamRoute } from './auth-create-team.js';
import { registerAuthSlugAvailableRoute } from './auth-slug-available.js';
import { registerAuthCreateOrganisationRoute } from './auth-create-organisation.js';
import { registerAuthSessionChoicesRoute } from './auth-session-choices.js';
import { registerAuthStartRoute } from './auth-start.js';
import { registerAuthTeamInviteLinkRoute } from './team-invite-link.js';
import { registerAuthTokenExchangeRoute } from './token-exchange.js';
import { registerSalesResearchJobGrantRoutes } from './job-grants.js';
import { registerAgentConnectionGrantRoutes } from './agent-connection-grants.js';
import { registerAuthVerifyCodeRoute } from './auth-verify-code.js';
import { registerAuthVerifyEmailRoute } from './verify-email.js';
import { registerAuthSocialRoute } from './social.js';
import { registerAuthCallbackRoute } from './callback.js';
import { registerFacebookEmailProofRoute } from './facebook-email-proof.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  options?: { includeWebsocket?: boolean; includeAssets?: boolean },
): void {
  registerMachineBrowserRoutes(app);
  registerPendingRegistrationRoutes(app);
  if (options?.includeWebsocket !== false) {
    registerRegistrationWebSocket(app);
  }
  registerLifecycleStatusRoutes(app);
  registerActionVerificationRoutes(app);
  registerAccountDeletionRequestRoutes(app);
  registerDebugLoginRoutes(app);
  registerSessionBrokerRoutes(app);
  registerAuthEntrypointRoute(app, { includeAssets: options?.includeAssets });
  registerAuthCallbackRoute(app);
  registerFacebookEmailProofRoute(app);
  registerAuthEmailResetPasswordRoute(app);
  registerAuthEmailTwoFaResetRoute(app);
  registerAuthEmailRegistrationLinkRoute(app);
  registerAuthEmailTeamInviteRoute(app);
  registerTeamInviteShortLinkRoute(app);
  registerAuthEmailTeamInviteOpenRoute(app);
  registerAuthLoginRoute(app);
  registerAccountRenewalRoute(app);
  registerAuthDomainMappingRoute(app);
  registerAuthRegisterRoute(app);
  registerAuthResetPasswordRoutes(app);
  registerAuthSelectTeamRoute(app);
  registerAuthCreateOrganisationRoute(app);
  registerAuthCreateTeamRoute(app);
  registerAuthSlugAvailableRoute(app);
  registerAuthSessionChoicesRoute(app);
  registerAuthSocialRoute(app);
  registerAuthStartRoute(app);
  registerAuthTeamInviteLinkRoute(app);
  registerAuthRevokeRoute(app);
  registerAuthTokenExchangeRoute(app);
  registerSalesResearchJobGrantRoutes(app);
  registerAgentConnectionGrantRoutes(app);
  registerAuthVerifyCodeRoute(app);
  registerAuthVerifyEmailRoute(app);
}
import { registerPendingRegistrationRoutes } from './registration.js';
import { registerRegistrationWebSocket } from './registration-websocket.js';
