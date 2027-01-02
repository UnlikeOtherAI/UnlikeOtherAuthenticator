import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';
import { AppError } from '../utils/errors.js';
import { z } from 'zod';
import { findJwkByKidDb, importClientJwkKey, jwkToPublic } from './client-jwk.service.js';
import { findLocalEnvConfigJwkForUrl } from './config-jwks.service.js';
import { normalizeDomain } from '../utils/domain.js';
import { getAdminAuthDomain, getEnv } from '../config/env.js';
import { tryParseHttpUrl, tryParseRedirectUrl } from '../utils/http-url.js';
import { getAppLogger } from '../utils/app-logger.js';
import { OrgFeaturesSchema } from './config-org-features.schema.js';
import { clientService, clientServiceContainsUrl } from '../utils/client-service.js';
import { teamRedirectTemplateProblem } from '../utils/team-redirect-template.js';
const CONFIG_JWT_ALLOWED_ALGS = ['RS256'] as const;
const CONFIG_JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const CONFIG_JWKS_CACHE_MAX_ENTRIES = 64;
type ConfigJwksCacheEntry = { expiresAt: number; jwks: ReturnType<typeof createRemoteJWKSet> };
const configJwksCache = new Map<string, ConfigJwksCacheEntry>();
export { fetchConfigJwtFromUrl } from './config-fetch.service.js';
const RedirectUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Boolean(tryParseRedirectUrl(value)));
const HexColorSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) =>
      value === 'transparent' ||
      /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value),
  );

const CssLengthSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => value === '0' || /^[0-9]+(?:\.[0-9]+)?(px|rem|em|%)$/.test(value));

/** Safe CSS value: no semicolons, braces, url(), or expression(). */
const SafeCssValueSchema = z
  .string()
  .trim()
  .max(200)
  .refine((value) => !/[{};]|url\s*\(|expression\s*\(/i.test(value));

const HttpUrlOrEmptySchema = z
  .string()
  .trim()
  .refine((value) => {
    if (value === '') return true;
    const parsed = tryParseHttpUrl(value);
    return Boolean(parsed && parsed.protocol === 'https:');
  });

const UiThemeSchema = z
  .object({
    colors: z
      .object({
        bg: HexColorSchema,
        surface: HexColorSchema,
        text: HexColorSchema,
        muted: HexColorSchema,
        primary: HexColorSchema,
        primary_text: HexColorSchema,
        border: HexColorSchema,
        danger: HexColorSchema,
        danger_text: HexColorSchema,
      })
      .passthrough(),
    radii: z
      .object({
        card: CssLengthSchema,
        button: CssLengthSchema,
        input: CssLengthSchema,
      })
      .passthrough(),
    density: z.enum(['compact', 'comfortable', 'spacious']),
    typography: z
      .object({
        font_family: z.string().trim().min(1).max(200),
        base_text_size: z.enum(['sm', 'md', 'lg']),
        font_import_url: HttpUrlOrEmptySchema.optional(),
      })
      .passthrough(),
    button: z
      .object({
        style: z.enum(['solid', 'outline', 'ghost']),
      })
      .passthrough(),
    card: z
      .object({
        style: z.enum(['plain', 'bordered', 'shadow']),
      })
      .passthrough(),
    logo: z
      .object({
        url: HttpUrlOrEmptySchema,
        alt: z.string().trim().min(1),
        rounded: z.boolean().optional().default(true),
        text: z.string().trim().max(100).optional(),
        font_size: CssLengthSchema.optional(),
        color: HexColorSchema.optional(),
        style: z.record(z.string(), SafeCssValueSchema).optional(),
      })
      .passthrough(),
    // Optional explicit overrides for advanced clients; validated if provided.
    css_vars: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const RequiredConfigSchema = z.object({
  domain: z.string().min(1).refine((value) => clientService(value) !== null),
  // Brief 6.6: validate redirect URLs from config before redirecting.
  redirect_urls: z.array(RedirectUrlSchema).min(1),
  enabled_auth_methods: z.array(z.string().min(1)).min(1),
  ui_theme: UiThemeSchema,
  // Brief: either single language or array of languages (dropdown enabled).
  // Keep config validation permissive for deployed consumer configs; strict RFC 5646
  // sanitization is enforced at /i18n and translation.service.ts before any AI prompt.
  language_config: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
});

export type RequiredClientConfig = z.infer<typeof RequiredConfigSchema>;

const RegistrationDomainMappingSchema = z
  .array(
    z.object({
      email_domain: z.string().trim().toLowerCase().min(1),
      org_id: z.string().trim().min(1),
      team_id: z.string().trim().min(1).optional(),
    }),
  )
  .optional()
  .superRefine((entries, ctx) => {
    if (!entries) return;

    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const domain = entries[i].email_domain;
      if (seen.has(domain)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate email_domain: ${domain}`,
          path: [i, 'email_domain'],
        });
      }
      seen.add(domain);
    }
  });

const AccessRequestConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    target_org_id: z.string().trim().min(1).optional(),
    target_team_id: z.string().trim().min(1).optional(),
    auto_grant_domains: z.array(z.string().trim().toLowerCase().min(1)).optional(),
    notify_org_roles: z.array(z.string().trim().min(1).max(50)).default(['owner', 'admin']),
    admin_review_url: z
      .string()
      .trim()
      .min(1)
      .refine((value) => Boolean(tryParseHttpUrl(value)))
      .optional(),
  })
  .superRefine((config, ctx) => {
    if (!config.enabled) {
      return;
    }

    if (!config.target_org_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'access_requests.target_org_id is required when access_requests.enabled=true',
        path: ['target_org_id'],
      });
    }

    if (!config.target_team_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'access_requests.target_team_id is required when access_requests.enabled=true',
        path: ['target_team_id'],
      });
    }
  });

const ClientConfigSchema = RequiredConfigSchema.extend({
  // Task 2.5: optional config fields.
  //
  // Note: property name starts with a digit, so it must be accessed using bracket notation.
  '2fa_enabled': z.boolean().optional().default(false),
  debug_enabled: z.boolean().optional().default(false),
  user_scope: z.enum(['global', 'per_domain']).optional().default('global'),
  allow_registration: z.boolean().optional().default(true),
  existing_user_registration_behavior: z
    .enum(['email_login_link', 'inline_sign_in'])
    .optional(),
  registration_mode: z
    .enum(['password_required', 'passwordless'])
    .optional()
    .default('password_required'),
  allowed_registration_domains: z.array(z.string().trim().toLowerCase().min(1)).min(1).optional(),
  registration_domain_mapping: RegistrationDomainMappingSchema,
  access_requests: AccessRequestConfigSchema.optional().default({
    enabled: false,
    notify_org_roles: ['owner', 'admin'],
  }),
  // Brief 8 / Phase 10.4: default language should come from the client website's selection.
  // This is the currently selected language (not the list of available languages).
  language: z.string().trim().min(1).optional(),
  // Slack-style login foundation (design §4.3, §4.4). Nothing reads this yet — Phase 3b wires the
  // email-code flow and team selection; this just makes it a valid, parsed config field.
  login_flow: z
    .object({
      email_code_enabled: z.boolean().default(false),
      team_selection: z.enum(['off', 'auto']).default('off'),
      team_interface: z.enum(['family', 'work']).optional(),
      // Opt in to public team navigation hints after mail-bound acceptance.
      invitation_return_target: z.boolean().optional(),
      // Optional exact organisation for this interactive sign-in, carried in the signed config.
      organization_id: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),
      // Deliver a team-scoped authorization code to the team's own address
      // (utils/team-redirect-template.ts). `redirect_url` is one of
      // `redirect_urls`; a sign-in that asks for it and finishes inside a team
      // is sent to `template` filled with that team's labels instead.
      team_redirect: z
        .object({
          redirect_url: z.string().trim().min(1).max(2048),
          template: z.string().trim().min(1).max(2048),
        })
        .strict()
        .optional(),
    })
    .optional()
    .default({ email_code_enabled: false, team_selection: 'off' }),
  // Docs/Auth/avatars.md §4: optional per-domain default for generated avatars. Absent means the
  // stable per-user pseudo-random pick; an unknown value rejects the config like any other invalid
  // claim. A `?style=` query parameter on the avatar endpoints still overrides this.
  avatars: z
    .object({
      default_style: z.enum(['tiles', 'waves', 'rings', 'mono']).optional(),
    })
    .optional(),
  // Tenant hostnames (Docs/brief.md, "Team Subdomain Clarification"). Absent
  // means the product does not route tenants by hostname, which is every
  // product until it says otherwise — the claim is additive and optional.
  //
  // `team_base_domain` is the product's own base, under which a team lives at
  // `<team.slug>.<organisation.slug>.<team_base_domain>`; UOA stores no
  // hostnames of its own, because the labels belong to UOA and the domain
  // belongs to the product.
  //
  // `reserved_labels` are the product's hostnames — its api, app, www — which
  // no tenant may take. They are added to this service's base list and can
  // never subtract from it, so a product cannot free `mx` for a customer and
  // lose its own mail.
  hostnames: z
    .object({
      team_base_domain: z.string().trim().min(1).max(253).optional(),
      reserved_labels: z.array(z.string().trim().min(1).max(63)).max(200).optional(),
    })
    .optional(),
  session: z
    .object({
      remember_me_enabled: z.boolean().default(true),
      remember_me_default: z.boolean().default(true),
      short_refresh_token_ttl_hours: z.number().int().min(1).max(168).default(1),
      long_refresh_token_ttl_days: z.number().int().min(1).max(90).default(30),
      access_token_ttl_minutes: z.number().int().min(15).max(60).optional(),
    })
    .optional()
    .default({
      remember_me_enabled: true,
      remember_me_default: true,
      short_refresh_token_ttl_hours: 1,
      long_refresh_token_ttl_days: 30,
    }),
  org_features: OrgFeaturesSchema,
}).superRefine((config, ctx) => {
  const logoUrl = config.ui_theme.logo.url.trim();
  if (logoUrl) {
    const logoHost = normalizeHostname(new URL(logoUrl).hostname);
    const configHost = clientService(config.domain)?.hostname;
    if (logoHost !== configHost) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ui_theme.logo.url must use the same origin as config.domain',
        path: ['ui_theme', 'logo', 'url'],
      });
    }
  }

  if (config.login_flow.team_interface && (config.login_flow.team_selection !== 'auto' || config.redirect_urls.length !== 1)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['login_flow', 'team_interface'],
      message: 'team_interface requires auto selection and one registered redirect' });
  }

  const teamRedirect = config.login_flow.team_redirect;
  if (teamRedirect) {
    const problem = config.redirect_urls.includes(teamRedirect.redirect_url)
      ? teamRedirectTemplateProblem({
          template: teamRedirect.template,
          redirectUrl: teamRedirect.redirect_url,
        })
      : 'redirect_url must be one of redirect_urls';
    if (problem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `login_flow.team_redirect: ${problem}`,
        path: ['login_flow', 'team_redirect'],
      });
    }
  }

  if (config.allow_registration === false && config.registration_mode === 'passwordless') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'registration_mode "passwordless" requires allow_registration to be true',
      path: ['registration_mode'],
    });
  }

  const domains = config.allowed_registration_domains;
  if (domains) {
    const seen = new Set<string>();
    for (let i = 0; i < domains.length; i++) {
      const domain = domains[i];
      if (seen.has(domain)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate allowed registration domain: ${domain}`,
          path: ['allowed_registration_domains', i],
        });
      }
      seen.add(domain);
    }
  }
});

export type ClientConfig = z.infer<typeof ClientConfigSchema>;

function warnUnreachableRegistrationDomainMappings(config: ClientConfig): void {
  const allowed = config.allowed_registration_domains;
  const mappings = config.registration_domain_mapping;
  if (!allowed?.length || !mappings?.length) {
    return;
  }

  const allowedSet = new Set(allowed);
  const unreachable = [...new Set(mappings.map((entry) => entry.email_domain))].filter(
    (domain) => !allowedSet.has(domain),
  );

  if (!unreachable.length) {
    return;
  }

  getAppLogger().warn(
    { domain: config.domain, unreachable },
    'registration_domain_mapping contains domains not in allowed_registration_domains',
  );
}

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

function getConfigJwks(jwksUrl: string): ReturnType<typeof createRemoteJWKSet> {
  let parsed: URL;
  try {
    parsed = new URL(jwksUrl);
  } catch {
    throw new AppError('INTERNAL', 500, 'CONFIG_JWKS_URL_INVALID');
  }

  const cacheKey = parsed.toString();
  const now = Date.now();
  const cached = configJwksCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) return cached.jwks;
    configJwksCache.delete(cacheKey);
  }
  const jwks = createRemoteJWKSet(parsed, { cacheMaxAge: CONFIG_JWKS_CACHE_TTL_MS });
  while (configJwksCache.size >= CONFIG_JWKS_CACHE_MAX_ENTRIES) {
    const oldest = configJwksCache.keys().next().value;
    if (oldest === undefined) break;
    configJwksCache.delete(oldest);
  }
  configJwksCache.set(cacheKey, { expiresAt: now + CONFIG_JWKS_CACHE_TTL_MS, jwks });
  return jwks;
}

function assertConfigJwtHeader(configJwt: string): string {
  const header = decodeProtectedHeader(configJwt);
  if (header.alg !== 'RS256') {
    throw new AppError('BAD_REQUEST', 400);
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    throw new AppError('BAD_REQUEST', 400);
  }
  return header.kid;
}

/**
 * Task 2.3: Verify the config JWT signature using the configured JWKS.
 *
 * Resolution order for the JWT's `kid`:
 *   1. Per-domain JWKs stored in `client_domain_jwks` (added via auto-onboarding or admin).
 *   2. The deployment-level `jwksUrl` (legacy `CONFIG_JWKS_URL`) as fallback.
 */
export async function verifyConfigJwtSignature(
  configJwt: string,
  jwksUrl: string,
): Promise<JWTPayload> {
  return (await verifyConfigJwtSignatureWithKeyDomain(configJwt, jwksUrl)).payload;
}

export async function verifyConfigJwtSignatureWithKeyDomain(
  configJwt: string,
  jwksUrl: string,
): Promise<{ payload: JWTPayload; keyDomain: string | null; keyDomainAllowedRedirectUrls?: string[] }> {
  try {
    const kid = assertConfigJwtHeader(configJwt);

    if (kid && getEnv().DATABASE_URL) {
      const dbKey = await findJwkByKidDb(kid).catch(() => null);
      if (dbKey) {
        const imported = await importClientJwkKey(jwkToPublic(dbKey.jwk));
        const { payload } = await jwtVerify(configJwt, imported, {
          algorithms: [...CONFIG_JWT_ALLOWED_ALGS],
          clockTolerance: 30,
        });
        return {
          payload,
          keyDomain: dbKey.domain.domain,
          ...(dbKey.domain.allowedRedirectUrls ? { keyDomainAllowedRedirectUrls: dbKey.domain.allowedRedirectUrls } : {}),
        };
      }
    }

    const localKey = await findLocalEnvConfigJwkForUrl(jwksUrl, kid);
    const verifyOptions = {
      algorithms: [...CONFIG_JWT_ALLOWED_ALGS],
      clockTolerance: 30,
    };
    const { payload } = localKey
      ? await jwtVerify(configJwt, localKey, verifyOptions)
      : await jwtVerify(configJwt, getConfigJwks(jwksUrl), verifyOptions);
    return { payload, keyDomain: null };
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Normalize all verification failures into a generic, user-safe error.
    throw new AppError('BAD_REQUEST', 400);
  }
}

/**
 * Task 2.8: Validate `domain` claim matches the origin of the request.
 *
 * We treat the config URL host as the deterministic "origin" for this auth initiation.
 * This prevents a client from hosting a valid config JWT for a different domain on their
 * own infrastructure.
 */
export function assertConfigDomainMatchesConfigUrl(domainClaim: string, configUrl: string): void {
  if (!clientServiceContainsUrl(domainClaim, configUrl)) {
    throw new AppError('BAD_REQUEST', 400);
  }
}

/**
 * Task 2.4: Validate required config fields from the verified config JWT payload.
 *
 * This asserts required keys and validates the UI theme shape so the Auth UI can be
 * fully config-driven (no hardcoded client styles).
   * Deeper validation such as domain/origin matching and redirect URL allowlisting is handled
   * in subsequent tasks.
 */
export function validateRequiredConfigFields(payload: JWTPayload): RequiredClientConfig {
  // JWTPayload is already JSON-ish but typed as unknown values; validate explicitly.
  return RequiredConfigSchema.parse(payload);
}

/**
 * Task 2.5: Parse optional config fields from the verified config JWT payload.
 *
 * Defaults:
 * - user_scope: "global"
 * - 2fa_enabled: false
 * - debug_enabled: false
 */
export function validateConfigFields(payload: JWTPayload): ClientConfig {
  const config = ClientConfigSchema.parse(payload);
  // The existing signed Google Admin config predates the flag. Keep the
  // signed bytes intact and apply the mandatory Admin policy on every read.
  if (payload['2fa_enabled'] === undefined && normalizeDomain(config.domain) === getAdminAuthDomain()) {
    config['2fa_enabled'] = true;
  }
  warnUnreachableRegistrationDomainMappings(config);
  return config;
}
