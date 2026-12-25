import type { PrismaClient } from '@prisma/client';
import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import type { BillingActorEndpoint } from './billing-actor-audience.service.js';
import { verifyBillingActor } from './billing-actor.service.js';
import type { VerifiedBillingAppKey } from './billing-app-key.service.js';
import { resolveBillingFundingViewer } from './billing-funding-viewer.service.js';
import { activeAuthorityUserWhere } from './organisation-team-authority.service.js';

export type OrganisationBillingContext = {
  request: { product: string; organisationId: string; teamId: string | null; userId: string };
  credential: VerifiedBillingAppKey; actorToken: string; endpoint: BillingActorEndpoint;
};

/** No tariff, provider, wallet or metering read is needed to answer admission. */
export async function authorizeOrganisationBilling(context: OrganisationBillingContext,
  prisma: PrismaClient = getAdminPrisma()) {
  if (context.credential.service.identifier !== context.request.product) {
    throw new AppError('FORBIDDEN',403,'BILLING_PRODUCT_MISMATCH');
  }
  const actor=await verifyBillingActor({ token: context.actorToken, credential: context.credential,
    endpoint: context.endpoint, request: context.request }, { prisma });
  const current=await prisma.user.findFirst({where:{...activeAuthorityUserWhere(),id:actor.sub,tokenVersion:actor.tv},select:{id:true}});
  if(!current)throw new AppError('FORBIDDEN',403,'BILLING_SUBJECT_NOT_ENTITLED');
  const viewer = await resolveBillingFundingViewer(context.request, { prisma });
  // An agent connection grant checks member-safe access only and never receives billing-manager diagnoses.
  return actor.agent_grant ? { ...viewer, billingManager: false } : viewer;
}
