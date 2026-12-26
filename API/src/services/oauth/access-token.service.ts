// RS256 resource access-token signing shared by confidential exchange and the
// optional public-client / MCP OAuth profile (brief §22.14-§22.15). These tokens
// are resource-bound (aud = the RFC 8707 `resource`) and resource servers verify
// them via GET /oauth/jwks.json with no shared secret. This is deliberately
// separate from HS256 client-domain access tokens and config-JWT verification.
import { randomUUID } from 'node:crypto';

import { type JWK, type KeyLike, SignJWT, createLocalJWKSet, importJWK } from 'jose';

import { getEnv, getPublicBaseUrl } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import type { PublicCredentialSource } from './credential-source.service.js';
import type { OrgContext } from '../org-context.service.js';

const ALG = 'RS256';

interface LoadedKey {
  privateKey: KeyLike;
  kid: string;
  publicJwk: JWK;
  localJwks: ReturnType<typeof createLocalJWKSet>;
}

let cached: LoadedKey | undefined;

function parsePrivateJwk(): { jwk: JWK; kid: string } {
  const raw = getEnv().MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK;
  if (!raw) throw new AppError('INTERNAL', 500, 'MCP_OAUTH_DISABLED');
  let jwk: JWK;
  try {
    jwk = JSON.parse(raw) as JWK;
  } catch {
    throw new AppError('INTERNAL', 500, 'MCP_OAUTH_KEY_INVALID');
  }
  // Need an RSA private key (has `d`, `n`, `e`) with a `kid` so the JWKS is resolvable.
  if (jwk.kty !== 'RSA' || !jwk.d || !jwk.kid || !jwk.n || !jwk.e) {
    throw new AppError('INTERNAL', 500, 'MCP_OAUTH_KEY_INVALID');
  }
  return { jwk, kid: jwk.kid };
}

/** Public half of the signing key: drop all private members, advertise sig/RS256.
 *  `n`/`e`/`kid` are guaranteed present by parsePrivateJwk. */
function toPublicJwk(priv: JWK): JWK {
  return { kty: 'RSA', n: priv.n, e: priv.e, kid: priv.kid, use: 'sig', alg: ALG };
}

async function load(): Promise<LoadedKey> {
  if (cached) return cached;
  const { jwk, kid } = parsePrivateJwk();
  const privateKey = (await importJWK(jwk, ALG)) as KeyLike;
  const publicJwk = toPublicJwk(jwk);
  cached = { privateKey, kid, publicJwk, localJwks: createLocalJWKSet({ keys: [publicJwk] }) };
  return cached;
}

/** Reset the cached key (tests mutate env between cases). */
export function resetAccessTokenKeyCache(): void {
  cached = undefined;
}

/** Cached local JWKS verifier for internal resource-token verification. */
export async function getAccessTokenLocalJwks(): Promise<ReturnType<typeof createLocalJWKSet>> {
  return (await load()).localJwks;
}

/** The public JWKS served at GET /oauth/jwks.json (access-token keys only). */
export async function getAccessTokenPublicJwks(): Promise<{ keys: JWK[] }> {
  const { publicJwk } = await load();
  return { keys: [publicJwk] };
}

/** A connection capability has its own token class and contains no account profile. */
type KelpieTicketClaims = PublicCredentialSource & {
  subject: string; clientId: string; appId: string; resource: string; issuer: string;
  credentialEpoch: number; twoFaCompleted: boolean; issuedAt: number; expiresAt: number;
};

export function signKelpieConnectionTicket(claims: KelpieTicketClaims): Promise<string> {
  return signKelpieTicket(claims, { token_use: 'kelpie_connect' });
}

/** LAN pairing proofs are challenge-bound and cannot authenticate a gateway/account. */
export function signKelpiePairingTicket(claims: KelpieTicketClaims & {
  challenge: string; pairingClientId: string;
}): Promise<string> {
  return signKelpieTicket(claims, { token_use: 'kelpie_pair', challenge: claims.challenge,
    pairing_client_id: claims.pairingClientId });
}

async function signKelpieTicket(claims: KelpieTicketClaims, binding: Record<string, string>): Promise<string> {
  const { privateKey, kid } = await load();
  return new SignJWT({ ...binding, scope: 'kelpie.connect',
    client_id: claims.clientId, app_id: claims.appId, tv: claims.credentialEpoch,
    twofa: claims.twoFaCompleted, assurance_id: claims.assuranceId, authentication_evidence_id: claims.authenticationEvidenceId,
    assurance_version: claims.assuranceId || claims.authenticationEvidenceId ? 1 : undefined })
    .setProtectedHeader({ alg: ALG, kid, typ: 'at+jwt' })
    .setIssuer(claims.issuer).setAudience(claims.resource).setSubject(claims.subject)
    .setJti(randomUUID()).setIssuedAt(claims.issuedAt).setExpirationTime(claims.expiresAt)
    .sign(privateKey);
}

export interface McpAccessTokenClaims extends PublicCredentialSource {
  credentialEpoch: number;
  twoFaCompleted?: boolean;
  subject: string;
  email: string;
  domain: string;
  clientId: string;
  role: 'superuser' | 'user';
  /** RFC 8707 resource the token is bound to; becomes the `aud`. */
  resource: string;
  issuer: string;
  ttlSeconds: number;
  scope?: string;
  org?: OrgContext | null;
}

/** Sign a resource-bound RS256 access token for the public-client profile. */
export async function signMcpAccessToken(claims: McpAccessTokenClaims): Promise<string> {
  const { privateKey, kid } = await load();
  const payload: Record<string, unknown> = {
    email: claims.email,
    domain: claims.domain,
    client_id: claims.clientId,
    token_use: 'public_oauth',
    assurance_id: claims.assuranceId, authentication_evidence_id: claims.authenticationEvidenceId,
    assurance_version: claims.assuranceId || claims.authenticationEvidenceId ? 1 : undefined,
    tv: claims.credentialEpoch,
    twofa: claims.twoFaCompleted === true,
    role: claims.role,
  };
  if (claims.scope) payload.scope = claims.scope;
  if (claims.org) payload.org = claims.org;

  try {
    return await new SignJWT(payload)
      .setProtectedHeader({ alg: ALG, kid, typ: 'at+jwt' })
      .setIssuer(claims.issuer)
      .setAudience(claims.resource)
      .setSubject(claims.subject)
      .setIssuedAt()
      .setExpirationTime(`${claims.ttlSeconds}s`)
      .sign(privateKey);
  } catch {
    throw new AppError('INTERNAL', 500, 'TOKEN_SIGN_FAILED');
  }
}

type ConfidentialTeamClaims =
  | {
      org: OrgContext;
      active: {
        orgId: string;
        teamId: string;
        /** Added by the signer from org.tenant_slug for tenant routing. */
        tenantSlug?: string;
      };
    }
  | {
      org?: undefined;
      active?: undefined;
    };

export type ConfidentialActorChain = {
  sub: string;
  product: string;
  act?: ConfidentialActorChain;
};

export type ConfidentialAccessTokenClaims = {
  assuranceId?: string;
  subject: string;
  credentialEpoch: number;
  email: string;
  sourceDomain: string;
  product: string;
  resource: string;
  issuer: string;
  ttlSeconds: number;
  expiresAtEpochSeconds?: number;
  scope: string;
  actor?: ConfidentialActorChain;
  jobCompute?: {
    grant_id: string;
    origin_invocation_id: string;
    ledger_job_id: string;
    water_job_id: string;
    scope_turn_id: string | null;
    purpose: 'research_compute' | 'scope_turn_compute';
    origin_product: string;
    origin_source_domain: string;
  };
  jobAuthorization?: {
    grant_handle: string;
    request_id: string;
    job_id: string;
    purpose: 'research_job';
    authorized_until: number;
  };
  /** A token minted from an agent connection grant, never from a person's session. */
  agentConnection?: { grant_handle: string; connection_id: string };
} & ConfidentialTeamClaims;

/**
 * Sign a resource-bound access token for a confidential RFC 8693 exchange.
 *
 * `azp` is the non-secret source domain. In particular this profile never copies
 * the domain-hash bearer credential into `client_id` (or any other claim).
 */
export async function signConfidentialAccessToken(
  claims: ConfidentialAccessTokenClaims,
): Promise<string> {
  const { privateKey, kid } = await load();
  const payload: Record<string, unknown> = {
    tv: claims.credentialEpoch,
    ...(claims.assuranceId ? { assurance_id: claims.assuranceId, assurance_version: 1 } : {}),
    email: claims.email,
    source_domain: claims.sourceDomain,
    azp: claims.sourceDomain,
    product: claims.product,
    scope: claims.scope,
  };
  if (claims.org && claims.active) {
    payload.org = claims.org;
    payload.active = {
      ...claims.active,
      tenantSlug: claims.org.tenant_slug,
    };
  }
  if (claims.actor) payload.act = claims.actor;
  if (claims.jobCompute) payload.job_compute = claims.jobCompute;
  if (claims.jobAuthorization) payload.job_authorization = claims.jobAuthorization;
  if (claims.agentConnection) payload.agent_connection = claims.agentConnection;

  try {
    const token = new SignJWT(payload)
      .setProtectedHeader({ alg: ALG, kid, typ: 'at+jwt' })
      .setIssuer(claims.issuer)
      .setAudience(claims.resource)
      .setSubject(claims.subject)
      .setJti(randomUUID())
      .setIssuedAt();
    token.setExpirationTime(claims.expiresAtEpochSeconds ?? `${claims.ttlSeconds}s`);
    return await token.sign(privateKey);
  } catch {
    throw new AppError('INTERNAL', 500, 'TOKEN_SIGN_FAILED');
  }
}

/** A host session and a gateway capability have distinct audiences and token classes. */
export async function signEmbeddedKelpieToken(claims: Record<string, unknown>, audience: string, tokenUse: 'embedded_kelpie_account' | 'embedded_kelpie_connect'): Promise<string> {
  const { privateKey, kid } = await load();
  return new SignJWT({ ...claims, token_use: tokenUse }).setProtectedHeader({ alg: ALG, kid, typ: 'at+jwt' })
    .setIssuer(getPublicBaseUrl()).setAudience(audience).sign(privateKey);
}
