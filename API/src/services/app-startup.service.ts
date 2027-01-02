import { Prisma, type PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { normalizeDomain } from '../utils/domain.js';
import { appHasDomain, resolveAppFeatureFlags } from './feature-flag-resolution.service.js';

type StartupPrisma = Pick<
  PrismaClient,
  | 'app'
  | 'featureFlagDefinition'
  | 'featureFlagRoleValue'
  | 'featureFlagUserOverride'
  | 'killSwitchEntry'
  | 'orgMember'
  | 'teamMember'
  | 'user'
  | 'organisation'
  | 'team'
>;

type StartupDeps = {
  env?: ReturnType<typeof getEnv>;
  prisma: StartupPrisma;
};

type StartupParams = {
  domain: string;
  appIdentifier: string;
  platform: 'ios' | 'android' | 'web' | 'macos' | 'windows' | 'other';
  versionName?: string;
  versionCode?: string;
  buildNumber?: string;
  userId?: string;
  teamId?: string;
};

type KillSwitchResponse = {
  id: string;
  type: string;
  titleKey: string | null;
  title: string | null;
  messageKey: string | null;
  message: string | null;
  primaryButtonKey: string | null;
  primaryButton: string | null;
  secondaryButtonKey: string | null;
  secondaryButton: string | null;
  storeUrl: string | null;
  latestVersion: string | null;
  cacheTtl: number;
};

export type AppStartupResponse = {
  killSwitch: KillSwitchResponse | null;
  flags: Record<string, boolean>;
  cacheTtl: number;
  serverTime: string;
  activatesIn?: number;
};

type AppRow = NonNullable<Awaited<ReturnType<StartupPrisma['app']['findFirst']>>>;
type KillSwitchRow = Awaited<ReturnType<StartupPrisma['killSwitchEntry']['findMany']>>[number];

const DEFAULT_CACHE_TTL = 3600;
const SOON_ACTIVATION_SECONDS = 900;

function emptyStartup(now = new Date()): AppStartupResponse {
  return {
    killSwitch: null,
    flags: {},
    cacheTtl: DEFAULT_CACHE_TTL,
    serverTime: now.toISOString(),
  };
}

function normalizeIdentifier(value: string): string {
  return value.trim().toLowerCase();
}

function versionForField(entry: KillSwitchRow, params: StartupParams): string | undefined {
  if (entry.versionField === 'versionName') return params.versionName;
  if (entry.versionField === 'versionCode') return params.versionCode;
  if (entry.versionField === 'buildNumber') return params.buildNumber;
  return undefined;
}

function compareSemver(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .split(/[.+-]/)
      .slice(0, 4)
      .map((part) => {
        const number = Number.parseInt(part, 10);
        return Number.isFinite(number) ? number : 0;
      });
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function compareVersions(a: string, b: string, scheme: string): number {
  if (scheme === 'integer') {
    const diff = Number.parseInt(a, 10) - Number.parseInt(b, 10);
    if (Number.isFinite(diff) && diff !== 0) return diff > 0 ? 1 : -1;
    return 0;
  }
  if (scheme === 'date') {
    const normalize = (value: string) => value.replaceAll('.', '').replaceAll('-', '');
    return normalize(a).localeCompare(normalize(b));
  }
  if (scheme === 'semver') return compareSemver(a, b);
  return a.localeCompare(b);
}

function versionMatches(entry: KillSwitchRow, params: StartupParams): boolean {
  if (entry.type === 'maintenance') return true;

  const value = versionForField(entry, params);
  if (!value) return false;

  const compared = compareVersions(value, entry.versionValue, entry.versionScheme);
  if (entry.operator === 'lt') return compared < 0;
  if (entry.operator === 'lte') return compared <= 0;
  if (entry.operator === 'gt') return compared > 0;
  if (entry.operator === 'gte') return compared >= 0;
  if (entry.operator === 'range') {
    if (!entry.versionMax) return false;
    return compared >= 0 && compareVersions(value, entry.versionMax, entry.versionScheme) <= 0;
  }
  return compared === 0;
}

function platformMatches(entry: KillSwitchRow, platform: StartupParams['platform']): boolean {
  return entry.platform === 'both' || entry.platform === platform;
}

function isTestUser(entry: KillSwitchRow, userId: string | undefined): boolean {
  return Boolean(
    userId &&
    Array.isArray(entry.testUserIds) &&
    entry.testUserIds.filter((item): item is string => typeof item === 'string').includes(userId),
  );
}

function activeNow(entry: KillSwitchRow, now: Date, userId: string | undefined): boolean {
  if (isTestUser(entry, userId)) return !entry.deactivateAt || entry.deactivateAt > now;
  if (!entry.active) return false;
  if (entry.activateAt && entry.activateAt > now) return false;
  if (entry.deactivateAt && entry.deactivateAt <= now) return false;
  return true;
}

function selectKillSwitch(
  entries: KillSwitchRow[],
  params: StartupParams,
  now: Date,
): { selected: KillSwitchRow | null; activatesIn?: number } {
  const matchingVersion = entries.filter(
    (entry) => platformMatches(entry, params.platform) && versionMatches(entry, params),
  );
  const activeEntries = matchingVersion.filter((entry) => activeNow(entry, now, params.userId));
  activeEntries.sort((a, b) => {
    const priority = b.priority - a.priority;
    if (priority !== 0) return priority;
    const created = a.createdAt.getTime() - b.createdAt.getTime();
    if (created !== 0) return created;
    return a.id.localeCompare(b.id);
  });

  const futureActivations = matchingVersion.flatMap((entry) => {
    if (!entry.active || !entry.activateAt || entry.activateAt <= now) return [];
    const seconds = Math.ceil((entry.activateAt.getTime() - now.getTime()) / 1000);
    return seconds > 0 ? [seconds] : [];
  });
  const activatesIn = futureActivations.length ? Math.min(...futureActivations) : undefined;

  return { selected: activeEntries[0] ?? null, activatesIn };
}

function toKillSwitchResponse(entry: KillSwitchRow, app: AppRow): KillSwitchResponse {
  return {
    id: entry.id,
    type: entry.type,
    titleKey: entry.titleKey,
    title: entry.title,
    messageKey: entry.messageKey,
    message: entry.message,
    primaryButtonKey: entry.primaryButtonKey,
    primaryButton: entry.primaryButton,
    secondaryButtonKey: entry.secondaryButtonKey,
    secondaryButton: entry.secondaryButton,
    storeUrl: entry.storeUrl ?? app.storeUrl,
    latestVersion: entry.latestVersion,
    cacheTtl: entry.cacheTtl,
  };
}

export async function getAppStartup(
  params: StartupParams,
  deps: StartupDeps,
): Promise<AppStartupResponse> {
  const now = new Date();
  const env = deps.env ?? getEnv();
  if (!env.DATABASE_URL) return emptyStartup(now);

  const domain = normalizeDomain(params.domain);
  const identifier = normalizeIdentifier(params.appIdentifier);

  // Single-SQL fast path for anonymous app startups (no per-user/team flag overrides):
  // collapses app, organisation lifecycle, feature flag definitions, and active kill switches
  // from 4 sequential/parallel queries into 1 round-trip.
  const rawPrisma = deps.prisma as Partial<PrismaClient>;
  if (
    !params.userId &&
    !params.teamId &&
    typeof rawPrisma.$queryRaw === 'function' &&
    !('mock' in rawPrisma.$queryRaw)
  ) {
    type StartupFastRow = {
      _fp?: number;
      app_id: string | null;
      store_url: string | null;
      feature_flags_enabled: boolean | null;
      org_lifecycle_status: string | null;
      flags: Array<{ key: string; default_state: boolean }> | null;
      kill_switches: Array<{
        id: string;
        app_id: string;
        platform: string;
        type: string;
        version_field: string;
        operator: string;
        version_value: string;
        version_max: string | null;
        version_scheme: string;
        name: string | null;
        store_url: string | null;
        title_key: string | null;
        title: string | null;
        message_key: string | null;
        message: string | null;
        primary_button_key: string | null;
        primary_button: string | null;
        secondary_button_key: string | null;
        secondary_button: string | null;
        latest_version: string | null;
        active: boolean;
        activate_at: string | null;
        deactivate_at: string | null;
        priority: number;
        test_user_ids: unknown;
        cache_ttl: number;
        created_at: string;
        updated_at: string;
      }> | null;
    };
    const fastRows = await rawPrisma.$queryRaw<StartupFastRow[]>(Prisma.sql`
      WITH matched_app AS (
        SELECT a."id", a."org_id", a."store_url", a."feature_flags_enabled", o."lifecycle_status"::text AS org_lifecycle_status
        FROM "apps" a
        JOIN "organisations" o ON o."id" = a."org_id"
        WHERE a."identifier" = ${identifier}
          AND a."active" = true
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(a."domains") d(val)
            WHERE LOWER(BTRIM(d.val)) = ${domain}
          )
        ORDER BY a."created_at" ASC
        LIMIT 1
      )
      SELECT
        1 AS _fp,
        ma."id" AS app_id,
        ma."store_url",
        ma."feature_flags_enabled",
        ma.org_lifecycle_status,
        CASE WHEN ma."id" IS NOT NULL AND ma."feature_flags_enabled" = true AND ma.org_lifecycle_status = 'ACTIVE'
          THEN COALESCE((
            SELECT json_agg(json_build_object('key', f."key", 'default_state', f."default_state"))
            FROM "feature_flag_definitions" f WHERE f."app_id" = ma."id"
          ), '[]'::json)
          ELSE '[]'::json
        END AS flags,
        CASE WHEN ma."id" IS NOT NULL
          THEN COALESCE((
            SELECT json_agg(row_to_json(ks))
            FROM "kill_switch_entries" ks
            WHERE ks."app_id" = ma."id"
              AND ks."active" = true
              AND (ks."deactivate_at" IS NULL OR ks."deactivate_at" > ${now})
          ), '[]'::json)
          ELSE '[]'::json
        END AS kill_switches
      FROM (SELECT 1) _one
      LEFT JOIN matched_app ma ON TRUE
    `);
    const fr = fastRows?.[0];
    if (fr && fr._fp === 1) {
      if (!fr.app_id) return emptyStartup(now);
      const flags: Record<string, boolean> = {};
      for (const f of fr.flags ?? []) flags[f.key] = Boolean(f.default_state);
      const ksRows = (fr.kill_switches ?? []).map((ks) => ({
        id: ks.id,
        appId: ks.app_id,
        platform: ks.platform,
        type: ks.type,
        versionField: ks.version_field,
        operator: ks.operator,
        versionValue: ks.version_value,
        versionMax: ks.version_max,
        versionScheme: ks.version_scheme,
        name: ks.name,
        storeUrl: ks.store_url,
        titleKey: ks.title_key,
        title: ks.title,
        messageKey: ks.message_key,
        message: ks.message,
        primaryButtonKey: ks.primary_button_key,
        primaryButton: ks.primary_button,
        secondaryButtonKey: ks.secondary_button_key,
        secondaryButton: ks.secondary_button,
        latestVersion: ks.latest_version,
        active: ks.active,
        activateAt: ks.activate_at ? new Date(ks.activate_at) : null,
        deactivateAt: ks.deactivate_at ? new Date(ks.deactivate_at) : null,
        priority: ks.priority,
        testUserIds: ks.test_user_ids,
        cacheTtl: ks.cache_ttl,
        createdAt: new Date(ks.created_at),
        updatedAt: new Date(ks.updated_at),
      })) as KillSwitchRow[];
      const { selected, activatesIn } = selectKillSwitch(ksRows, params, now);
      const cacheTtl = selected
        ? selected.cacheTtl
        : activatesIn && activatesIn <= SOON_ACTIVATION_SECONDS
          ? Math.min(DEFAULT_CACHE_TTL, activatesIn)
          : DEFAULT_CACHE_TTL;
      const response: AppStartupResponse = {
        killSwitch: selected ? toKillSwitchResponse(selected, { storeUrl: fr.store_url } as AppRow) : null,
        flags,
        cacheTtl,
        serverTime: now.toISOString(),
      };
      if (activatesIn !== undefined && activatesIn <= SOON_ACTIVATION_SECONDS) {
        response.activatesIn = activatesIn;
      }
      return response;
    }
  }

  const apps = await deps.prisma.app.findMany({
    where: {
      identifier,
      active: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  const app = apps.find((candidate) => appHasDomain(candidate, domain));
  if (!app?.active) return emptyStartup(now);

  const [flags, killSwitchEntries] = await Promise.all([
    resolveAppFeatureFlags(
      app,
      {
        userId: params.userId,
        teamId: params.teamId,
      },
      deps,
      { unauthorizedSubject: 'defaults' },
    ),
    deps.prisma.killSwitchEntry.findMany({
      where: {
        appId: app.id,
        ...(params.userId ? {} : { active: true }),
        OR: [{ deactivateAt: null }, { deactivateAt: { gt: now } }],
      },
    }),
  ]);

  const { selected, activatesIn } = selectKillSwitch(killSwitchEntries, params, now);
  const cacheTtl = selected
    ? selected.cacheTtl
    : activatesIn && activatesIn <= SOON_ACTIVATION_SECONDS
      ? Math.min(DEFAULT_CACHE_TTL, activatesIn)
      : DEFAULT_CACHE_TTL;
  const response: AppStartupResponse = {
    killSwitch: selected ? toKillSwitchResponse(selected, app) : null,
    flags,
    cacheTtl,
    serverTime: now.toISOString(),
  };
  if (activatesIn !== undefined && activatesIn <= SOON_ACTIVATION_SECONDS) {
    response.activatesIn = activatesIn;
  }
  return response;
}
