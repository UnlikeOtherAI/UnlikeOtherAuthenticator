import { isIP } from 'node:net';
import { requireIdentityEmail } from './entity-lifecycle.service.js';
import { Prisma, type BanType, type PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';

type BanPrisma = Pick<PrismaClient, 'user' | 'ban'>;

type BanDeps = {
  prisma?: BanPrisma;
};

type BanRule = { type: BanType; value: string };

type Principal = {
  email: string;
  userId: string | null;
  ip: string | null;
};

const MAX_PATTERN_LENGTH = 320;

function resolvePrisma(injected?: BanPrisma): BanPrisma | null {
  if (injected) return injected;
  return getEnv().DATABASE_URL ? (getAdminPrisma() as BanPrisma) : null;
}

/**
 * Anchored, case-insensitive shell-style glob (`*` = any run, `?` = single char) implemented
 * with a linear backtracking-free two-pointer scan so admin-supplied patterns with repeated
 * `*` wildcards can never trigger exponential ReDoS.
 */
function globMatches(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p || p.length > MAX_PATTERN_LENGTH) return false;
  const s = value.toLowerCase();
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let matchSi = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starPi = pi;
      matchSi = si;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      matchSi += 1;
      si = matchSi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

type ParsedIp = { version: 4 | 6; value: bigint };

function parseIpv4BigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    acc = (acc << 8n) | BigInt(n);
  }
  return acc;
}

function parseIpAddress(raw: string): ParsedIp | null {
  const stripped = raw.trim().toLowerCase().split('%')[0] ?? '';
  const version = isIP(stripped);
  if (version === 4) {
    const value = parseIpv4BigInt(stripped);
    return value === null ? null : { version: 4, value };
  }
  if (version !== 6) return null;
  let valueStr = stripped;
  if (valueStr.includes('.')) {
    const lastColon = valueStr.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIpv4BigInt(valueStr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    valueStr = `${valueStr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = valueStr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const parts = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (parts.length !== 8) return null;
  let acc = 0n;
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    acc = (acc << 16n) | BigInt(Number.parseInt(part, 16));
  }
  // Unwrap IPv4-mapped IPv6 (`::ffff:0:0/96`) to canonical IPv4 so IPv4 bans and CIDRs match.
  if ((acc >> 32n) === 0xffffn) {
    return { version: 4, value: acc & 0xffffffffn };
  }
  return { version: 6, value: acc };
}

/** Exact IP or CIDR containment supporting IPv4, IPv6, and IPv4-mapped IPv6 (`::ffff:a.b.c.d`). */
function ipMatches(banValue: string, ip: string): boolean {
  const ban = banValue.trim().toLowerCase();
  const candidate = ip.trim().toLowerCase();
  if (!ban || !candidate) return false;
  if (!ban.includes('/')) {
    const parsedBan = parseIpAddress(ban);
    const parsedCandidate = parseIpAddress(candidate);
    if (parsedBan && parsedCandidate) {
      return parsedBan.version === parsedCandidate.version && parsedBan.value === parsedCandidate.value;
    }
    return ban === candidate;
  }

  const slashParts = ban.split('/');
  if (slashParts.length !== 2) return false;
  const network = slashParts[0] ?? '';
  const bitsRaw = slashParts[1] ?? '';
  if (!/^\d{1,3}$/.test(bitsRaw)) return false;
  const bits = Number(bitsRaw);
  const net = parseIpAddress(network);
  const target = parseIpAddress(candidate);
  if (!net || !target || net.version !== target.version) return false;
  const totalBits = net.version === 4 ? 32 : 128;
  if (bits < 0 || bits > totalBits) return false;
  if (bits === 0) return true;
  const shift = BigInt(totalBits - bits);
  return (net.value >> shift) === (target.value >> shift);
}

export function matchesRule(rule: BanRule, principal: Principal): boolean {
  switch (rule.type) {
    case 'EMAIL':
      return rule.value.trim().toLowerCase() === principal.email;
    case 'PATTERN':
      return globMatches(rule.value, principal.email);
    case 'USER':
      return principal.userId !== null && rule.value === principal.userId;
    case 'IP':
      return principal.ip !== null && ipMatches(rule.value, principal.ip);
    default:
      return false;
  }
}

/**
 * Enforce the admin-managed ban list for a successfully authenticated user.
 *
 * Bans apply at three scopes — the client domain, any organisation the user belongs to,
 * and any team the user belongs to (all scoped to the login domain) — and always override
 * any allow-list. A SUPERUSER on the login domain bypasses bans, matching the allow-list
 * semantics in {@link assertEmailDomainAllowedForLogin}.
 *
 * Reads run on the BYPASSRLS admin client because login has no tenant context yet. Throws a
 * generic `ACCESS_DENIED` (no enumeration) when a ban matches.
 */
export async function assertNotBannedAtLogin(
  params: { userId: string; domain: string; ip?: string | null; orgId?: string | null; teamId?: string | null },
  deps?: BanDeps,
): Promise<void> {
  const prisma = resolvePrisma(deps?.prisma);
  if (!prisma || typeof prisma.ban?.findMany !== 'function') return;

  const loginDomain = normalizeDomain(params.domain);
  const rawPrisma = prisma as Partial<PrismaClient>;
  if (typeof rawPrisma.$queryRaw === 'function' && !('mock' in rawPrisma.$queryRaw)) {
    const rows = await rawPrisma.$queryRaw<
      Array<{
        _fp: number;
        u_id: string | null;
        u_email: string | null;
        is_superuser: boolean | null;
        bans: Array<{ type: BanType; value: string }> | null;
      }>
    >(Prisma.sql`
      WITH u AS (
        SELECT id, email::text AS email
        FROM users
        WHERE id = ${params.userId} AND lifecycle_status = 'ACTIVE'
        LIMIT 1
      ),
      is_su AS (
        SELECT EXISTS (
          SELECT 1 FROM domain_roles dr
          WHERE dr.user_id = (SELECT id FROM u) AND dr.domain = ${loginDomain} AND dr.role = 'SUPERUSER'
        ) AS flag
      ),
      matched_bans AS (
        SELECT b.type::text AS type, b.value
        FROM bans b
        WHERE (SELECT id FROM u) IS NOT NULL
          AND NOT (SELECT flag FROM is_su)
          AND (
            (b.domain = ${loginDomain} AND b.org_id IS NULL AND b.team_id IS NULL)
            OR (${Boolean(params.orgId)} AND b.org_id = ${params.orgId ?? null})
            OR (${Boolean(params.teamId)} AND b.team_id = ${params.teamId ?? null})
            OR b.org_id IN (
              SELECT om.org_id FROM org_members om
              JOIN organisations o ON o.id = om.org_id
              WHERE om.user_id = (SELECT id FROM u) AND o.domain = ${loginDomain}
            )
            OR b.team_id IN (
              SELECT tm.team_id FROM team_members tm
              JOIN teams t ON t.id = tm.team_id
              JOIN organisations o ON o.id = t.org_id
              WHERE tm.user_id = (SELECT id FROM u) AND o.domain = ${loginDomain}
            )
          )
      )
      SELECT
        1 AS _fp,
        u.id AS u_id,
        u.email AS u_email,
        (SELECT flag FROM is_su) AS is_superuser,
        (SELECT COALESCE(json_agg(json_build_object('type', mb.type, 'value', mb.value)), '[]'::json) FROM matched_bans mb) AS bans
      FROM (SELECT 1) _one
      LEFT JOIN u ON TRUE
    `);
    const r = rows?.[0];
    if (r && r._fp === 1) {
      if (!r.u_id || r.is_superuser) return;
      const bans = r.bans ?? [];
      if (bans.length === 0) return;
      const principal: Principal = {
        email: requireIdentityEmail(r.u_email).trim().toLowerCase(),
        userId: params.userId,
        ip: params.ip ?? null,
      };
      if (bans.some((ban) => matchesRule(ban, principal))) {
        throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
      }
      return;
    }
  }

  const user = await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', id: params.userId },
    select: {
      email: true,
      domainRoles: { where: { domain: loginDomain }, select: { role: true } },
      orgMembers: { where: { org: { domain: loginDomain } }, select: { orgId: true } },
      teamMembers: {
        where: { team: { org: { domain: loginDomain } } },
        select: { teamId: true },
      },
    },
  });
  if (!user) return;

  // A SUPERUSER on the login domain bypasses every ban, like the allow-list.
  if ((user.domainRoles ?? []).some((role) => role.role === 'SUPERUSER')) return;

  const orgIds = [...new Set([...(user.orgMembers ?? []).map((member) => member.orgId), ...(params.orgId ? [params.orgId] : [])])];
  const teamIds = [...new Set([...(user.teamMembers ?? []).map((member) => member.teamId), ...(params.teamId ? [params.teamId] : [])])];

  const bans = await prisma.ban.findMany({
    where: {
      OR: [
        { domain: loginDomain, orgId: null, teamId: null },
        ...(orgIds.length ? [{ orgId: { in: orgIds } }] : []),
        ...(teamIds.length ? [{ teamId: { in: teamIds } }] : []),
      ],
    },
    select: { type: true, value: true },
  });
  if (bans.length === 0) return;

  const principal: Principal = {
    email: requireIdentityEmail(user.email).trim().toLowerCase(),
    userId: params.userId,
    ip: params.ip ?? null,
  };

  if (bans.some((ban) => matchesRule(ban, principal))) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
  }
}

/**
 * Whether a would-be registrant is banned at the client-domain scope. A brand-new user has
 * no org/team membership yet, so only domain-scope EMAIL / PATTERN / IP bans can apply.
 * Returns a boolean so the caller can fail closed without leaking which check tripped.
 */
export async function isPrincipalBannedForRegistration(
  params: { domain: string; email: string; ip?: string | null },
  deps?: BanDeps,
): Promise<boolean> {
  const prisma = resolvePrisma(deps?.prisma);
  if (!prisma) return false;

  const domain = normalizeDomain(params.domain);

  const bans = await prisma.ban.findMany({
    where: {
      domain,
      orgId: null,
      teamId: null,
      type: { in: ['EMAIL', 'PATTERN', 'IP'] },
    },
    select: { type: true, value: true },
  });
  if (bans.length === 0) return false;

  const principal: Principal = {
    email: params.email.trim().toLowerCase(),
    userId: null,
    ip: params.ip ?? null,
  };

  return bans.some((ban) => matchesRule(ban, principal));
}
