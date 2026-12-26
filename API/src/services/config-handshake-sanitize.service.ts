import { decodeJwt, decodeProtectedHeader } from 'jose';

const safeJwtHeaderKeys = new Set(['alg', 'typ', 'kid']);
const safeConfigJwtPayloadKeys = new Set([
  'iss',
  'sub',
  'aud',
  'exp',
  'nbf',
  'iat',
  'jti',
  'domain',
  'redirect_urls',
  'registration_redirect_urls',
  'enabled_auth_methods',
  'ui_theme',
  'language_config',
  '2fa_enabled',
  'debug_enabled',
  'user_scope',
  'allow_registration',
  'existing_user_registration_behavior',
  'registration_mode',
  'allowed_registration_domains',
  'registration_domain_mapping',
  'access_requests',
  'language',
  'session',
  'org_features',
  'avatars',
]);
const emptyAllowedKeys = new Set<string>();
const safeConfigJwtNestedKeys = new Map<string, ReadonlySet<string>>([
  [
    'payload.ui_theme',
    new Set(['colors', 'radii', 'density', 'typography', 'button', 'card', 'logo', 'css_vars']),
  ],
  [
    'payload.ui_theme.colors',
    new Set(['bg', 'surface', 'text', 'muted', 'primary', 'primary_text', 'border', 'danger', 'danger_text']),
  ],
  ['payload.ui_theme.radii', new Set(['card', 'button', 'input'])],
  ['payload.ui_theme.typography', new Set(['font_family', 'base_text_size', 'font_import_url'])],
  ['payload.ui_theme.button', new Set(['style'])],
  ['payload.ui_theme.card', new Set(['style'])],
  ['payload.ui_theme.logo', new Set(['url', 'alt', 'text', 'font_size', 'color', 'style'])],
  ['payload.registration_domain_mapping', new Set(['email_domain', 'org_id', 'team_id'])],
  [
    'payload.access_requests',
    new Set([
      'enabled',
      'target_org_id',
      'target_team_id',
      'auto_grant_domains',
      'notify_org_roles',
      'admin_review_url',
    ]),
  ],
  ['payload.avatars', new Set(['default_style'])],
  [
    'payload.session',
    new Set([
      'remember_me_enabled',
      'remember_me_default',
      'short_refresh_token_ttl_hours',
      'long_refresh_token_ttl_days',
      'access_token_ttl_minutes',
    ]),
  ],
  [
    'payload.org_features',
    new Set([
      'enabled',
      'groups_enabled',
      'user_needs_team',
      'max_teams_per_org',
      'max_groups_per_org',
      'max_members_per_org',
      'max_members_per_team',
      'max_members_per_group',
      'max_team_memberships_per_user',
      'org_roles',
      'max_flags_per_app',
      'scim_override_retention',
      'global_missing_flag_default',
      'allow_user_create_org',
      'backend_org_management',
    ]),
  ],
]);

export function sanitizeConfigJwtForHandshakeLog(configJwt: string | undefined): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  redactions: string[];
} {
  const redactions: string[] = [];
  let header: Record<string, unknown> = {};
  let payload: Record<string, unknown> = {};

  if (configJwt) {
    try {
      header = sanitizeObject(decodeProtectedHeader(configJwt), redactions, 'header');
    } catch {
      redactions.push('header_undecodable');
    }

    try {
      payload = sanitizeObject(decodeJwt(configJwt), redactions, 'payload');
    } catch {
      redactions.push('payload_undecodable');
      redactions.push('undecodable_jwt');
    }
  }

  return { header, payload, redactions };
}

function sanitizeObject(
  value: unknown,
  redactions: string[],
  path = '',
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  const allowedKeys = allowedKeysForPath(path);
  const sanitized: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (isSensitiveKey(key)) {
      sanitized[key] = '[redacted]';
      redactions.push(nextPath);
      continue;
    }

    if (allowedKeys && !allowedKeys.has(key)) {
      sanitized[key] = '[redacted_unrecognized]';
      redactions.push(nextPath);
      continue;
    }

    sanitized[key] = sanitizeValue(item, redactions, nextPath);
  }
  return sanitized;
}

function sanitizeValue(value: unknown, redactions: string[], path: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeValue(item, redactions, `${path}[${index}]`));
  }

  if (value && typeof value === 'object') {
    return sanitizeObject(value, redactions, path);
  }

  if (typeof value === 'string') {
    return sanitizeStringValue(value, redactions, path);
  }

  return value;
}

function allowedKeysForPath(path: string): ReadonlySet<string> | undefined {
  const normalized = normalizeSanitizePath(path);
  if (normalized === 'header') return safeJwtHeaderKeys;
  if (normalized === 'payload') return safeConfigJwtPayloadKeys;
  return (
    safeConfigJwtNestedKeys.get(normalized) ??
    (normalized.startsWith('payload.') ? emptyAllowedKeys : undefined)
  );
}

function normalizeSanitizePath(path: string): string {
  return path.replace(/\[\d+\]/g, '');
}

function sanitizeStringValue(value: string, redactions: string[], path: string): string {
  if (!shouldStripUrlQuery(path)) return value;

  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) {
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      redactions.push(path);
    }
    return url.toString();
  } catch {
    const queryIndex = value.search(/[?#]/);
    if (queryIndex >= 0) {
      redactions.push(path);
      return value.slice(0, queryIndex) || '[redacted_url]';
    }
    return value;
  }
}

function shouldStripUrlQuery(path: string): boolean {
  const normalized = normalizeSanitizePath(path);
  return (
    normalized === 'payload.redirect_urls' ||
    normalized === 'payload.registration_redirect_urls' ||
    normalized.endsWith('_url') ||
    normalized.endsWith('_urls') ||
    normalized.endsWith('.url') ||
    normalized.endsWith('.font_import_url') ||
    normalized.endsWith('.admin_review_url')
  );
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized.includes('secret') ||
    normalized.includes('password') ||
    normalized.includes('token') ||
    normalized.includes('key')
  );
}
