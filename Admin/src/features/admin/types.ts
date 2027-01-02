export type AuthMethod = 'email' | 'google' | 'github' | 'apple' | 'facebook' | 'linkedin' | 'x' | 'microsoft';

export type EntityStatus = 'active' | 'expired' | 'disabled' | 'banned' | 'deleting' | 'deleted';

export type UoaRole = 'owner' | 'admin' | 'member';

export type TeamRole = 'admin' | 'member';

export type TwoFaPolicy = 'off' | 'optional' | 'required';

export type OrganisationTwoFaPolicy = 'inherit' | TwoFaPolicy;

export type Domain = {
  id: string;
  name: string;
  label: string;
  kind?: 'client' | 'platform_admin' | 'unregistered';
  registered?: boolean;
  isInternalPlatform?: boolean;
  secretAge: string | null;
  secretOld: boolean;
  users: number;
  orgs: number;
  status: EntityStatus;
  twoFaPolicy: TwoFaPolicy;
  allowedEmailDomains: string[];
  allowedEmails: string[];
  allowedRedirectUrls: string[];
  created: string;
  hash: string;
};

export type DomainDirectoryDetail = {
  domain: Domain;
  organisations: Organisation[];
  teams: Array<Team & { orgName: string }>;
  users: UserSummary[];
};

export type AdminSuperuser = {
  userId: string;
  email: string;
  name: string | null;
  createdAt: string;
};

export type DomainEmailConfig = {
  domain: string;
  enabled: boolean;
  mailingDomain: string | null;
  fromAddress: string | null;
  fromName: string | null;
  replyToDefault: string | null;
  sesRegion: string;
  sesVerification: string | null;
  sesDkim: string | null;
  sesVerificationToken: string | null;
  dkimTokens: string[];
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DomainEmailSettings = {
  config: DomainEmailConfig | null;
  liveStatus: { verification: string | null; dkim: string | null };
  dnsRecords: {
    verification: { record: string } | null;
    dkim: Array<{ cname: string; value: string }>;
  } | null;
  adminCredentialsConfigured: boolean;
};

export type DomainEmailRegistration = {
  verification: { record: string; status: string };
  dkim: Array<{ cname: string; value: string }>;
};

export type Team = {
  nessieInferenceAllowed?: boolean;
  id: string;
  orgId: string;
  name: string;
  description: string;
  isDefault: boolean;
  members: number;
  allowedEmailDomains: string[];
  allowedEmails: string[];
};

/** Where a user's avatar image came from (see Docs/Auth/avatars.md §1). */
export type AvatarSource = 'uploaded' | 'provider' | 'generated';

/** Result of storing a user avatar through the admin avatar endpoint. */
export type UserAvatarUpload = {
  ok: boolean;
  avatar: {
    // An upload always resolves to "uploaded"; the other sources are fallbacks, never a PUT result.
    source: AvatarSource;
    content_type: string;
    size_bytes: number;
    updated_at: string;
  };
};

/** Result of storing a team ("company") avatar through the admin avatar endpoint. */
export type TeamAvatarUpload = {
  ok: boolean;
  avatar: {
    // Kept open: team fallbacks (external icon URL, generated image) are not the user AvatarSource set.
    source: string;
    content_type: string;
    size_bytes: number;
    updated_at: string;
  };
};

export type UserSummary = {
  id: string;
  name: string | null;
  email: string | null;
  userDomain?: string | null;
  deleted?: boolean;
  domains: string[];
  twofa: boolean;
  deeptestNessieInferenceAllowed?: boolean;
  lastLogin: string;
  status: EntityStatus;
  method: AuthMethod;
  created: string;
  accountExpiresAt?: string | null;
  accountDeletionRequestedAt?: string | null;
  accountRenewalRequest?: { id: string; status: 'pending' | 'approved' | 'declined'; requestedAt: string;
    reviewedAt: string | null; approvedUntil: string | null } | null;
  // Additive field: optional while the API ships it.
  avatarSource?: AvatarSource;
};

export type OrganisationMember = Omit<UserSummary, 'domains' | 'created'> & {
  role: UoaRole;
  teams: string[];
  teamRoles: Record<string, TeamRole>;
};

export type Organisation = {
  id: string;
  name: string;
  slug: string;
  domain?: string;
  domainLabel?: string;
  allowedRedirectUrls?: string[];
  allowedEmailDomains: string[];
  allowedEmails: string[];
  created: string;
  owner: Pick<UserSummary, 'id' | 'name' | 'email'> | null;
  twoFaPolicy: OrganisationTwoFaPolicy;
  domainTwoFaPolicy?: TwoFaPolicy;
  effectiveTwoFaPolicy?: TwoFaPolicy;
  teams: Team[];
  members: OrganisationMember[];
  preapprovedMembers: PreapprovedMember[];
};

export type PreapprovedMember = {
  id: string;
  email: string;
  role: UoaRole;
  orgRole?: 'member' | 'admin';
  targetTeam: string;
  method: 'ANY' | 'EMAIL' | 'GOOGLE' | 'GITHUB' | 'MICROSOFT' | 'APPLE';
  status: 'pending' | 'claimed' | 'accepted' | 'declined' | 'replaced' | 'revoked' | 'expired';
  approvalStatus?: 'not_required' | 'pending' | 'approved' | 'denied';
  targetTeamId?: string;
  created: string;
};

export type LoginLog = {
  id: string;
  userId?: string | null;
  occurredAt?: string;
  ts: string;
  user: string | null;
  domain: string;
  method: AuthMethod;
  ip: string;
  userAgent: string;
  result: 'ok' | 'fail';
};

export type HandshakeErrorLog = {
  id: string;
  ts: string;
  app: string;
  appId: string;
  domain: string;
  organisation: string;
  endpoint: string;
  phase: 'config_fetch' | 'config_domain' | 'jwt_verify' | 'startup' | 'token_exchange';
  statusCode: number;
  errorCode: string;
  summary: string;
  details: string[];
  missingClaims: string[];
  ip: string;
  userAgent: string;
  requestId: string;
  requestJson: Record<string, unknown>;
  responseJson: Record<string, unknown>;
  jwtHeader: Record<string, string>;
  jwtPayload: Record<string, unknown>;
  redactions: string[];
};

export type BanRecord = {
  id: string;
  value: string;
  label?: string;
  bannedAt: string;
  reason?: string;
  hits?: number;
  expiry?: string | null;
};

export type AppFlagSummary = {
  id: string;
  name: string;
  identifier: string;
  domain: string;
  org: string;
  orgId: string;
  platform: AppPlatformKind;
  domains: string[];
  storeUrl?: string;
  offlinePolicy: 'allow' | 'block' | 'cached';
  pollIntervalSeconds: number;
  flags: number;
  platforms: FeaturePlatform[];
  flagDefinitions: FeatureFlagDefinition[];
  killSwitches: KillSwitchEntry[];
  audienceGroups: FeatureAudienceGroup[];
  status: EntityStatus;
};

export type AppPlatformKind = 'ios' | 'android' | 'web' | 'macos' | 'windows' | 'linux' | 'iot' | 'tv' | 'console' | 'other';

export type FeaturePlatform = {
  id: string;
  name: string;
  key: string;
  kind: AppPlatformKind;
  identifier?: string;
};

export type FeatureFlagDefinition = {
  id: string;
  key: string;
  description: string;
  defaultState: boolean;
  platformMode: 'all' | 'selected';
  platformIds: string[];
  updated: string;
};

export type KillSwitchEntry = {
  id: string;
  name: string;
  platformMode: 'all' | 'selected';
  platformIds: string[];
  type: 'hard' | 'soft' | 'info' | 'maintenance';
  versionField: 'versionName' | 'versionCode' | 'buildNumber';
  operator: 'lt' | 'lte' | 'eq' | 'gte' | 'gt' | 'range';
  versionValue: string;
  versionMax: string | null;
  versionScheme: 'semver' | 'integer' | 'date' | 'custom';
  latestVersion?: string;
  active: boolean;
  priority: number;
  cacheTtl: number;
  updated: string;
};

export type FeatureAudienceGroup = {
  id: string;
  name: string;
  description: string;
  userMode: 'all' | 'selected';
  userIds: string[];
  platformMode: 'all' | 'selected';
  platformIds: string[];
  featureFlagIds: string[];
  killSwitchIds: string[];
  active: boolean;
  updated: string;
};

export type AdminData = {
  stats: {
    users: number;
    domains: number;
    orgs: number;
    loginsToday: number;
  };
  domains: Domain[];
  organisations: Organisation[];
  users: UserSummary[];
  logs: LoginLog[];
  handshakeErrors: HandshakeErrorLog[];
  bans: {
    emails: BanRecord[];
    patterns: BanRecord[];
    ips: BanRecord[];
    users: BanRecord[];
  };
  apps: AppFlagSummary[];
  pendingIntegrationRequestsCount?: number;
};

export type IntegrationRequestStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED';

export type IntegrationRequestSummary = {
  id: string;
  domain: string;
  status: IntegrationRequestStatus;
  contact_email: string;
  kid: string;
  jwk_fingerprint: string;
  jwks_url: string;
  config_url: string | null;
  decline_reason: string | null;
  reviewed_at: string | null;
  reviewed_by_email: string | null;
  client_domain_id: string | null;
  submitted_at: string;
  last_seen_at: string;
};

export type IntegrationRequestDetail = IntegrationRequestSummary & {
  public_jwk: Record<string, unknown>;
  config_summary: Record<string, unknown> | null;
  pre_validation_result: Record<string, unknown> | null;
};

export type IntegrationClaimCredentials = {
  domain: string;
  client_secret: string;
  client_hash: string;
  hash_prefix: string;
};

export type IntegrationClaimDeliveryMode = 'email' | 'reveal';

export type IntegrationRequestDetailWithCredentials = IntegrationRequestDetail & {
  delivery_mode?: IntegrationClaimDeliveryMode;
  email_dispatched?: boolean;
  credentials?: IntegrationClaimCredentials;
};

export type DomainJwk = {
  id: string;
  kid: string;
  fingerprint: string;
  active: boolean;
  created_at: string;
  deactivated_at: string | null;
  created_by_email: string | null;
};

export type DomainSignatureSettings = {
  enabled: boolean;
  policy_revision: number;
  retention_days: number | null;
  created_at: string | null;
  updated_at: string | null;
};

export type AgreementVersionStatus = 'draft' | 'published' | 'superseded' | 'withdrawn';
export type AgreementSigningMethod = 'clickwrap' | 'typed_name';

export type DomainAgreementVersion = {
  id: string;
  version: number;
  title: string;
  original_filename: string;
  source_pdf_sha256: string;
  signing_method: AgreementSigningMethod;
  acceptance_statement: string;
  status: AgreementVersionStatus;
  published_at: string | null;
  effective_at: string | null;
  published_by_email: string | null;
  created_at: string;
  signature_count?: number;
};

export type DomainAgreement = {
  id: string;
  title: string;
  description: string | null;
  display_order: number;
  required_for_access: boolean;
  created_at: string;
  updated_at: string;
  versions: DomainAgreementVersion[];
};

export type DomainSignatureAuditEvent = {
  id: string;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

export type DomainSignatureOverview = {
  settings: DomainSignatureSettings;
  agreements: DomainAgreement[];
  audit_events: DomainSignatureAuditEvent[];
};

export type AgreementSignatureRevocation = {
  actor_email: string;
  reason: string;
  revoked_at: string;
};

export type AgreementSignatureRecord = {
  id: string;
  verification_reference: string;
  user_id: string;
  user_email: string;
  signer_name: string | null;
  domain: string;
  agreement_id: string;
  agreement_title: string;
  agreement_version_id: string;
  agreement_version: number;
  signing_method: AgreementSigningMethod;
  typed_name: string | null;
  acceptance_statement: string;
  source_pdf_sha256: string;
  auth_method: string;
  two_fa_completed: boolean;
  ip_address: string;
  user_agent: string;
  evidence_manifest_sha256: string;
  receipt_pdf_sha256: string;
  evidence_key_id: string;
  signed_at: string;
  revocation: AgreementSignatureRevocation | null;
};

export type AgreementSignatureSearchResult = {
  data: AgreementSignatureRecord[];
  next_cursor: string | null;
};

export type SearchResult =
  | { type: 'organisation'; organisation: Organisation }
  | { type: 'team'; organisation: Organisation; team: Team }
  | { type: 'user'; user: UserSummary };
