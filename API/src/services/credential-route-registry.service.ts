import { assertProductParticipation } from './product-participation.service.js';
import { assertCredentialArtifactProof, type CredentialArtifactSource } from './credential-artifact.service.js';
import { assertIndependentSourceStillAdmitted } from './credential-admission.service.js';
import type { AuthenticationEvidence, Prisma, PrismaClient } from '@prisma/client';
import { getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { requireProductAssurance } from './session-assurance.service.js';
import { requireAuthenticationEvidence } from './authentication-evidence.service.js';
import { assertOrgAccessPolicy } from './org-sso-policy.service.js';

/** The registry dispatches real authority checks; route labels never constitute evidence. */
export const credentialRouteRegistry = {
  configured_access: { authority: 'global', source: 'session' },
  organisation_access: { authority: 'org', source: 'session' },
  confidential_subject: { authority: 'context', source: 'session' },
  chained_subject: { authority: 'org', source: 'session' },
  chained_delegation: { authority: 'global', source: 'session' },
  scoped_action: { authority: 'org', source: 'session' },
  billing_actor: { authority: 'org', source: 'session' },
  broker_source: { authority: 'global', source: 'session' },
  configured_authorization: { authority: 'continuation', source: 'evidence' },
  public_authorization: { authority: 'global', source: 'evidence' },
  login_chooser: { authority: 'continuation', source: 'evidence' },
  factor_challenge: { authority: 'continuation', source: 'evidence' },
  management_factor: { authority: 'global', source: 'evidence' },
  factor_enrollment: { authority: 'global', source: 'evidence' },
  signature_continuation: { authority: 'continuation', source: 'evidence' },
  public_access: { authority: 'global', source: 'either' },
  native_refresh: { authority: 'global', source: 'session' },
  kelpie_connect: { authority: 'global', source: 'either' },
  kelpie_pair: { authority: 'global', source: 'either' },
  global_action: { authority: 'global', source: 'session' },
  debug_source: { authority: 'continuation', source: 'session' },
} as const;
export type CredentialSurface = keyof typeof credentialRouteRegistry;
type Db = PrismaClient | Prisma.TransactionClient;
export type CredentialAuthorityInput = {
  userId: string; clientDomain: string; credentialEpoch: number; orgId?: string | null; teamId?: string | null;
  nativeApp?: string; assuranceId?: string; assuranceReference?: string; authenticationEvidenceId?: string; method?: string;
  allowConsumedEvidence?: boolean; artifact?: CredentialArtifactSource;
  prevalidatedEvidence?: AuthenticationEvidence;
};
function denied(): never { throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED'); }

/** Invoke only after the artifact's signature/purpose/browser binding has been verified. */
export async function authorizeCredentialSurface(surface: CredentialSurface, input: CredentialAuthorityInput, db: Db) {
  const rule = credentialRouteRegistry[surface]; if (!rule) denied();
  const familySource = Boolean(input.assuranceId || input.assuranceReference);
  if ((familySource && input.authenticationEvidenceId) || (familySource && rule.source === 'evidence') ||
    (input.authenticationEvidenceId && rule.source === 'session')) {
    await assertProductParticipation(db, input.userId, input.clientDomain, input.nativeApp);
    denied();
  }
  let source: { id: string; method: string; provenance: string; expiresAt: Date; orgId: string | null; teamId: string | null;
    connectionId: string | null; amr: string[]; mfaSource?: string | null } | null = null;
  let validatedSessionAssurance: Awaited<ReturnType<typeof requireProductAssurance>> = null;
  if (input.authenticationEvidenceId) {
    const pre = input.prevalidatedEvidence;
    const reusePre =
      Boolean(pre) &&
      pre?.id === input.authenticationEvidenceId &&
      pre?.userId === input.userId &&
      pre?.clientDomain === input.clientDomain &&
      pre?.credentialEpoch === input.credentialEpoch &&
      pre?.provenance === 'independent' &&
      !pre?.revokedAt &&
      (input.allowConsumedEvidence || !pre?.consumedAt);
    const [, proof] = await Promise.all([
      assertProductParticipation(db, input.userId, input.clientDomain, input.nativeApp),
      reusePre && pre
        ? Promise.resolve(pre)
        : requireAuthenticationEvidence({ id: input.authenticationEvidenceId, userId: input.userId,
            clientDomain: input.clientDomain, credentialEpoch: input.credentialEpoch, allowConsumed: input.allowConsumedEvidence }, db),
    ]);
    if (proof.purpose !== 'authorize' || (input.method && input.method !== proof.method)) denied();
    source = proof;
  } else {
    const [, proof] = await Promise.all([
      assertProductParticipation(db, input.userId, input.clientDomain, input.nativeApp),
      requireProductAssurance({ id: input.assuranceId, reference: input.assuranceReference,
        userId: input.userId, clientDomain: input.clientDomain, credentialEpoch: input.credentialEpoch,
        orgId: input.orgId, teamId: input.teamId }, db),
    ]);
    validatedSessionAssurance = proof;
    if (proof) source = { ...proof, provenance: proof.method };
  }
  if (!source && ['sso', 'sso_recovery', 'recovery'].includes(input.method ?? '')) denied();
  if (!source && input.method) await assertIndependentSourceStillAdmitted({ userId: input.userId,
    methods: [input.method], personalFactorCompleted: false }, db);
  if (input.artifact) assertCredentialArtifactProof(input.artifact, source);
  if (source && (rule.authority === 'global' || (rule.authority === 'context' && !input.orgId)) && source.provenance !== 'independent') denied();
  if (source && source.provenance !== 'independent' && ((input.orgId && source.orgId !== input.orgId) ||
    (input.teamId && source.teamId && source.teamId !== input.teamId))) denied();
  if (rule.authority === 'org' && !input.orgId) denied();
  if (input.orgId && rule.authority !== 'global') await assertOrgAccessPolicy({ userId: input.userId,
    domain: input.clientDomain, orgId: input.orgId, assuranceId: input.assuranceId ?? (input.assuranceReference ? source?.id : undefined),
    authenticationEvidenceId: input.authenticationEvidenceId, allowConsumedEvidence: input.allowConsumedEvidence,
    prevalidatedAssurance: validatedSessionAssurance }, db);
  return source;
}

/** Signature-only boot mode cannot accept an artifact advertising known scoped provenance. */
export async function authorizeCredentialSurfaceWhenAvailable(surface: CredentialSurface, input: CredentialAuthorityInput, db?: Db) {
  if (db || getEnv().DATABASE_URL) return authorizeCredentialSurface(surface, input, db ?? getAdminPrisma());
  if (input.assuranceId || input.assuranceReference || input.authenticationEvidenceId ||
    ['sso', 'sso_recovery', 'recovery'].includes(input.method ?? '')) {
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'ASSURANCE_STORE_REQUIRED');
  }
  return null;
}
