/**
 * Thin typed wrapper over fetch for the Auth SPA.
 *
 * The auth API returns either the expected JSON payload (2xx) or a generic
 * `{ error: 'Request failed' }` envelope. Some flows may also include a small
 * allowlisted machine-readable `code` so callers can pick the right i18n key.
 */

export type ApiSuccess<T> = {
  ok: true;
  status: number;
  data: T;
};

export type ApiFailure = {
  ok: false;
  status: number;
  retryAfter?: number;
  /** The generic error string from `{ error }` if present, otherwise null. */
  error: string | null;
  /** Machine-readable public error code when the API intentionally exposes one. */
  code: string | null;
};

export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

export type QueryValue = string | number | boolean | null | undefined;

function appendQuery(url: URL, query?: Record<string, QueryValue>): void {
  if (!query) return;
  for (const [key, value] of Object.entries(query)) {
    if (value === null || value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  // Paths are always relative to the auth origin — the SPA lives in the
  // popup served by the same host as the API. Reject absolute URLs so a
  // stray `https://attacker.example/...` value can never bypass the base.
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('//')) {
    throw new Error('Absolute URLs not permitted');
  }
  const url = new URL(path, window.location.origin);
  appendQuery(url, query);
  return url.toString();
}

function extractError(body: unknown): string | null {
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as Record<string, unknown>).error;
    if (typeof e === 'string') return e;
  }
  return null;
}

function extractCode(body: unknown): string | null {
  if (body && typeof body === 'object' && 'code' in body) {
    const code = (body as Record<string, unknown>).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  options: {
    query?: Record<string, QueryValue>;
    body?: unknown;
    csrfToken?: string;
  } = {},
): Promise<ApiResult<T>> {
  const url = buildUrl(path, options.query);

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(options.csrfToken ? { 'X-UOA-CSRF': options.csrfToken } : {}),
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    return { ok: false, status: 0, error: null, code: null };
  }

  const json = await parseJsonSafe(response);

  if (!response.ok) {
    const seconds = response.status === 429 ? Number(response.headers?.get('Retry-After')) : 0;
    return {
      ...(Number.isSafeInteger(seconds) && seconds > 0 ? { retryAfter: seconds } : {}),
      ok: false,
      status: response.status,
      error: extractError(json),
      code: extractCode(json),
    };
  }

  return { ok: true, status: response.status, data: json as T };
}

export function getJson<TRes>(
  path: string,
  query?: Record<string, QueryValue>,
): Promise<ApiResult<TRes>> {
  return request<TRes>('GET', path, { query });
}

export function postJson<TReq, TRes>(
  path: string,
  body: TReq,
  query?: Record<string, QueryValue>,
): Promise<ApiResult<TRes>> {
  return request<TRes>('POST', path, { query, body });
}

export type ApiBinarySuccess = {
  ok: true;
  status: number;
  data: Blob;
  contentType: string | null;
  etag: string | null;
};

export type ApiBinaryResult = ApiBinarySuccess | ApiFailure;

/** POST a JSON capability request and return the exact binary response bytes. */
export async function postBinary<TReq>(path: string, body: TReq): Promise<ApiBinaryResult> {
  const url = buildUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/pdf', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, error: null, code: null };
  }
  if (!response.ok) {
    const json = await parseJsonSafe(response);
    return {
      ok: false,
      status: response.status,
      error: extractError(json),
      code: extractCode(json),
    };
  }
  return {
    ok: true,
    status: response.status,
    data: await response.blob(),
    contentType: response.headers.get('content-type'),
    etag: response.headers.get('etag'),
  };
}

/**
 * Phase 3c (design §11.2): the query parameters every `/auth/*` flow endpoint needs — the
 * same shape `LoginForm`/`RegisterForm` build inline, pulled out so the code-entry and
 * team-chooser calls can share it.
 */
export type AuthFlowQuery = {
  configUrl: string;
  managementOrgId?: string | null;
  machineRequestId?: string | null;
  machineManagement?: boolean;
  redirectUrl?: string | null;
  codeChallenge?: string | null;
  codeChallengeMethod?: 'S256' | null;
  requestAccess?: boolean;
  /** The relying party's opaque `state`. Sent only on the calls that begin a
   *  flow; once UOA has minted a login_token the signed value is authoritative
   *  and later hops must not re-supply it. */
  state?: string | null;
};

function buildAuthFlowQuery(params: AuthFlowQuery): Record<string, QueryValue> {
  const query: Record<string, QueryValue> = { config_url: params.configUrl };
  if (params.redirectUrl) query.redirect_url = params.redirectUrl;
  if (params.codeChallenge && params.codeChallengeMethod) {
    query.code_challenge = params.codeChallenge;
    query.code_challenge_method = params.codeChallengeMethod;
  }
  if (params.requestAccess) query.request_access = true;
  if (params.state) query.state = params.state;
  if (params.machineRequestId) query.machine_request_id = params.machineRequestId;
  if (params.machineManagement) query.machine_management = 'true';
  if (params.managementOrgId) query.management_org_id = params.managementOrgId;
  return query;
}

export type AuthStartRequest = { email: string };
export type AuthStartResponse = { message: string };

/** POST /auth/start — Slack-style email-first entry point (Phase 3b). */
export function authStart(
  body: AuthStartRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<AuthStartResponse>> {
  return postJson<AuthStartRequest, AuthStartResponse>(
    '/auth/start',
    body,
    buildAuthFlowQuery(query),
  );
}

export type VerifyLoginCodeRequest = {
  email: string;
  code: string;
  remember_me?: boolean;
};

/**
 * The three shapes `/auth/verify-code`, `/auth/select-team`, and a chooser-producing
 * `/auth/login` can all resolve to (mirrors the Phase 3b API route bodies field-for-field —
 * see `auth-verify-code.ts` / `auth-select-team.ts`). The chooser payload has no `ok` field.
 */
export type TeamChooserResponse = {
  login_token: string;
  teams: unknown[];
  pending_invites: unknown[];
  can_create_org: boolean;
};

export type TwoFaRequiredResponse = {
  ok: true;
  twofa_required: true;
  twofa_token: string;
};

export type TwoFaEnrollRequiredResponse = {
  ok: true;
  twofa_enroll_required: true;
  setup_token: string;
  otpauth_uri?: string;
  qr_svg?: string;
  manual_secret?: string;
};

export type AuthFlowFinalResponse = {
  ok: true;
  code?: string;
  redirect_to?: string;
  access_request_status?: 'pending';
};

export type AuthFlowResponse =
  | TeamChooserResponse
  | TwoFaRequiredResponse
  | TwoFaEnrollRequiredResponse
  | AuthFlowFinalResponse;

/** POST /auth/verify-code — verify an emailed 6-digit sign-in code (Phase 3b). */
export function verifyLoginCode(
  body: VerifyLoginCodeRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<AuthFlowResponse>> {
  return postJson<VerifyLoginCodeRequest, AuthFlowResponse>(
    '/auth/verify-code',
    body,
    buildAuthFlowQuery(query),
  );
}

export type SelectTeamRequest = {
  login_token: string;
  teamId?: string;
  inviteId?: string;
  action?: 'accept' | 'decline';
  remember_me?: boolean;
};

/** The hosted chooser deliberately offers only policies it can describe safely. */
export type TeamJoinPolicy = 'HIDDEN' | 'INVITE_ONLY' | 'OPEN_TO_ORG';

export type CreateOrganisationRequest = {
  login_token: string;
  name: string;
  /**
   * The address the person chose. Omitted lets the server derive one from the
   * name; supplied, the server validates it and refuses with a reason rather
   * than quietly storing something else.
   */
  slug?: string;
  /** Optional for compatibility; the server defaults to INVITE_ONLY when omitted. */
  join_policy?: TeamJoinPolicy;
  remember_me?: boolean;
};

/** Why an address cannot be used, as the server names it. */
export type SlugUnavailableReason =
  | 'taken'
  | 'too_short'
  | 'too_long'
  | 'charset'
  | 'double_hyphen'
  | 'all_digits'
  | 'reserved';

export type SlugAvailabilityRequest = {
  login_token: string;
  slug: string;
  /** Present for a team address; absent asks about a new organisation's own. */
  org_id?: string;
};

export type SlugAvailabilityResponse = {
  ok: true;
  available: boolean;
  slug?: string;
  reason?: SlugUnavailableReason;
};

/** `/auth/create-team` adds the org the team belongs to — that's the level above. */
export type CreateTeamRequest = CreateOrganisationRequest & { org_id: string };

/** POST /auth/select-team — choose a team or accept/decline an invite (Phase 3b). */
export function selectTeam(
  body: SelectTeamRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<AuthFlowResponse>> {
  return postJson<SelectTeamRequest, AuthFlowResponse>(
    '/auth/select-team',
    body,
    buildAuthFlowQuery(query),
  );
}

/** Begins exact-org management; the server completes the existing personal factor policy. */
export function startOrganisationManagement(body: { login_token: string; org_id: string }, query: AuthFlowQuery) {
  return postJson<typeof body, AuthFlowResponse>('/auth/organisation-access/start', body, buildAuthFlowQuery(query));
}

/**
 * POST /auth/slug-available — whether an address may be taken.
 *
 * Verifies the login capability without consuming it, so the field can ask
 * repeatedly while somebody types.
 */
export function checkSlugAvailability(
  body: SlugAvailabilityRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<SlugAvailabilityResponse>> {
  return postJson<SlugAvailabilityRequest, SlugAvailabilityResponse>(
    '/auth/slug-available',
    body,
    buildAuthFlowQuery(query),
  );
}

/** POST /auth/create-organisation — create and immediately select a new tenant team. */
export function createOrganisation(
  body: CreateOrganisationRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<AuthFlowResponse>> {
  return postJson<CreateOrganisationRequest, AuthFlowResponse>(
    '/auth/create-organisation',
    body,
    buildAuthFlowQuery(query),
  );
}

/**
 * POST /auth/create-team — create a further team inside an organisation the user already
 * belongs to, then select it. The sibling of `createOrganisation`, which creates a first *org*.
 */
export function createTeam(
  body: CreateTeamRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<AuthFlowResponse>> {
  return postJson<CreateTeamRequest, AuthFlowResponse>(
    '/auth/create-team',
    body,
    buildAuthFlowQuery(query),
  );
}

export type SessionChoicesRequest = { login_token: string };

/**
 * The bare chooser shape `/auth/session-choices` returns — unlike `TeamChooserResponse` it
 * never carries a `login_token` (the caller already holds one; that's what it sent).
 */
export type SessionChoicesResponse = {
  teams: unknown[];
  pending_invites: unknown[];
  can_create_org: boolean;
  creatable_orgs?: unknown[];
};

/**
 * POST /auth/session-choices — hydrate the chooser payload for a `login_token` seeded via a
 * redirect (Phase 3c follow-up, design §4.3 Task 7 remainder: the social callback can't inline
 * the chooser payload the way `/auth/verify-code`/`/auth/login` do).
 */
export function fetchSessionChoices(
  body: SessionChoicesRequest,
  query: AuthFlowQuery,
): Promise<ApiResult<SessionChoicesResponse>> {
  return postJson<SessionChoicesRequest, SessionChoicesResponse>(
    '/auth/session-choices',
    body,
    buildAuthFlowQuery(query),
  );
}
