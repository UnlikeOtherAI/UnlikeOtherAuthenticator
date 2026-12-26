import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { formatSelfKycStatus, type SelfKycStatus } from './kyc-verification.service.js';
import { writeOrgAuditLog } from './org-audit-log.service.js';
import {
  configRoleHoldsCapability,
  GUEST_ROLE,
  type RoleGrantsConfig,
} from './role-grants.js';

export type OrgContractSection = {
  id: string;
  title: string;
  paragraphs: readonly string[];
};

export type OrgContractDocument = {
  version: string;
  revised_at: string;
  draft: boolean;
  sha256: string;
  sections: readonly OrgContractSection[];
};

export type OrgContractAgreement =
  | { state: 'unsigned' }
  | { state: 'asked'; asked_at: string; asked_user_id: string; asked_name: string }
  | {
      state: 'signed';
      signed_at: string;
      signed_by_user_id: string;
      signed_by_name: string;
      signer_role: string;
      version: string;
      verification_reference: string;
    };

export type OrgContractStatusResponse = {
  organisation_id: string;
  organisation_name: string;
  contract_key: string;
  document: OrgContractDocument;
  agreement: OrgContractAgreement;
  viewer_kyc: SelfKycStatus;
  viewer_can_sign: boolean;
};

const DEEPTEST_CONTRACT_SECTIONS: readonly OrgContractSection[] = [
  {
    id: 'authority',
    title: 'Authorisation to test',
    paragraphs: [
      'The Organisation warrants that it owns, or holds written permission from the rightful owner to test, every source code repository, build artifact, and target system submitted to DeepTest.',
      'Before starting any security review on a repository, the member creating the project re-confirms that the Organisation holds current authorisation for that exact repository and branch.',
    ],
  },
  {
    id: 'scope',
    title: 'Permitted scope and prohibited use',
    paragraphs: [
      'DeepTest runs automated source, architecture, and security analysis tools designed to surface exploitable weaknesses. The Organisation will use DeepTest strictly for defensive security assessment of its own or explicitly authorised software.',
      'The Organisation must not submit third-party repositories, infrastructure, or production systems without prior written authorisation, nor use DeepTest outputs to attack, disrupt, or gain unauthorised access to any system.',
    ],
  },
  {
    id: 'identity',
    title: 'Verified identity and signatory standing',
    paragraphs: [
      'Every individual who signs this Agreement or opens a security project in Nessie must first complete identity verification through Stripe Identity recorded by UnlikeOtherAI Authenticator.',
      'The individual signing this Agreement declares that they hold authority to bind the Organisation for all teams within the Organisation, and that their verified identity and role are recorded as durable audit evidence.',
    ],
  },
  {
    id: 'confidentiality',
    title: 'Handling of vulnerability findings',
    paragraphs: [
      'Findings, verified source excerpts, reproduction steps, and remediation guidance are restricted to verified members explicitly added to the security project.',
      'DeepTest processes repository snapshots solely to perform the requested review and does not publish or share findings outside the Organisation’s authorised security project.',
    ],
  },
  {
    id: 'liability',
    title: 'Responsibility and revocation',
    paragraphs: [
      'Automated security reviews reduce risk but do not guarantee the absence of defects. The Organisation remains responsible for evaluating and applying fixes and for complying with applicable computer-misuse laws.',
      'UnlikeOtherAI may suspend or revoke access immediately if unauthorised testing is reported or suspected, while retaining the immutable signature and audit record.',
    ],
  },
];

const DEEPTEST_DOCUMENT_VERSION = '1.0';
const DEEPTEST_DOCUMENT_REVISED_AT = '2026-12-20';
const DEEPTEST_DOCUMENT_SHA256 = crypto
  .createHash('sha256')
  .update(
    JSON.stringify({
      key: 'deeptest_authorization',
      version: DEEPTEST_DOCUMENT_VERSION,
      revised_at: DEEPTEST_DOCUMENT_REVISED_AT,
      sections: DEEPTEST_CONTRACT_SECTIONS,
    }),
  )
  .digest('hex');

const CONTRACTS: Record<string, OrgContractDocument> = {
  deeptest_authorization: {
    version: DEEPTEST_DOCUMENT_VERSION,
    revised_at: DEEPTEST_DOCUMENT_REVISED_AT,
    draft: false,
    sha256: DEEPTEST_DOCUMENT_SHA256,
    sections: DEEPTEST_CONTRACT_SECTIONS,
  },
};

export function getPublishedOrgContractDocument(contractKey: string): OrgContractDocument {
  const doc = CONTRACTS[contractKey];
  if (!doc) {
    throw new AppError('NOT_FOUND', 404, 'CONTRACT_NOT_FOUND');
  }
  return doc;
}

type ContractDb = Pick<
  PrismaClient,
  | 'organisation'
  | 'orgMember'
  | 'user'
  | 'userIdentityVerification'
  | 'organisationContractSignature'
  | 'organisationContractSignRequest'
  | 'orgAuditLog'
> & {
  $transaction?: PrismaClient['$transaction'];
  $queryRaw?: PrismaClient['$queryRaw'];
};

async function runContractWriteTransaction<T>(
  prisma: ContractDb,
  fn: (tx: ContractDb) => Promise<T>,
): Promise<T> {
  if (typeof prisma.$transaction === 'function') {
    return prisma.$transaction((tx) => fn(tx as unknown as ContractDb));
  }
  return fn(prisma);
}

async function requireActiveOrgMembership(
  prisma: ContractDb,
  orgId: string,
  userId: string,
): Promise<{ orgName: string; role: string }> {
  const [org, membership] = await Promise.all([
    prisma.organisation.findUnique({
      where: { id: orgId },
      select: { id: true, name: true, lifecycleStatus: true },
    }),
    prisma.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId } },
      select: { status: true, role: true },
    }),
  ]);
  if (
    !org ||
    org.lifecycleStatus !== 'ACTIVE' ||
    !membership ||
    membership.status !== 'ACTIVE' ||
    membership.role === GUEST_ROLE
  ) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
  }
  return { orgName: org.name, role: membership.role };
}

function canSignOrgContract(config: RoleGrantsConfig | undefined, orgRole: string): boolean {
  return configRoleHoldsCapability(config ?? {}, 'org', orgRole, 'organisation.manage');
}

export async function getOrgContractStatus(
  params: { orgId: string; contractKey: string; callerUserId: string; config?: RoleGrantsConfig },
  deps?: { prisma?: ContractDb },
): Promise<OrgContractStatusResponse> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const document = getPublishedOrgContractDocument(params.contractKey);
  const { orgName, role } = await requireActiveOrgMembership(prisma, params.orgId, params.callerUserId);

  const [callerUser, callerKyc, activeSignature, latestRequest] = await Promise.all([
    prisma.user.findUnique({ where: { id: params.callerUserId }, select: { name: true } }),
    prisma.userIdentityVerification.findUnique({ where: { userId: params.callerUserId } }),
    prisma.organisationContractSignature.findFirst({
      where: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        contractVersion: document.version,
        revokedAt: null,
      },
      include: { signedBy: { select: { name: true, email: true } } },
      orderBy: { signedAt: 'desc' },
    }),
    prisma.organisationContractSignRequest.findFirst({
      where: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        resolvedAt: null,
      },
      include: { requestedTo: { select: { name: true, email: true } } },
      orderBy: { requestedAt: 'desc' },
    }),
  ]);

  let agreement: OrgContractAgreement;
  if (activeSignature) {
    agreement = {
      state: 'signed',
      signed_at: activeSignature.signedAt.toISOString(),
      signed_by_user_id: activeSignature.signedByUserId,
      signed_by_name:
        activeSignature.signedBy.name?.trim() || activeSignature.signedBy.email || 'Member',
      signer_role: activeSignature.signerRole,
      version: activeSignature.contractVersion,
      verification_reference: activeSignature.verificationReference,
    };
  } else if (latestRequest) {
    agreement = {
      state: 'asked',
      asked_at: latestRequest.requestedAt.toISOString(),
      asked_user_id: latestRequest.requestedToUserId,
      asked_name:
        latestRequest.requestedTo.name?.trim() || latestRequest.requestedTo.email || 'Colleague',
    };
  } else {
    agreement = { state: 'unsigned' };
  }

  return {
    organisation_id: params.orgId,
    organisation_name: orgName,
    contract_key: params.contractKey,
    document,
    agreement,
    viewer_kyc: formatSelfKycStatus(params.callerUserId, callerKyc, callerUser?.name),
    viewer_can_sign: canSignOrgContract(params.config, role),
  };
}

export async function signOrgContract(
  params: {
    orgId: string;
    contractKey: string;
    callerUserId: string;
    signerRole: string;
    contractVersion: string;
    authorityDeclared: boolean;
    scopeDeclared: boolean;
    config?: RoleGrantsConfig;
  },
  deps?: { prisma?: ContractDb },
): Promise<OrgContractStatusResponse> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const document = getPublishedOrgContractDocument(params.contractKey);
  if (params.contractVersion !== document.version) {
    throw new AppError('BAD_REQUEST', 409, 'CONTRACT_VERSION_MISMATCH');
  }
  if (!params.authorityDeclared || !params.scopeDeclared) {
    throw new AppError('BAD_REQUEST', 400, 'VALIDATION_ERROR');
  }
  return runContractWriteTransaction(prisma, async (tx) => {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`SELECT id FROM organisations WHERE id = ${params.orgId} FOR UPDATE`;
    }
    const { role } = await requireActiveOrgMembership(tx, params.orgId, params.callerUserId);
    if (!canSignOrgContract(params.config, role)) {
      throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
    }

    const kyc = await tx.userIdentityVerification.findUnique({
      where: { userId: params.callerUserId },
    });
    if (!kyc || kyc.status !== 'verified' || !kyc.verifiedAt) {
      throw new AppError('FORBIDDEN', 403, 'KYC_REQUIRED');
    }

    const existing = await tx.organisationContractSignature.findFirst({
      where: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        contractVersion: document.version,
        revokedAt: null,
      },
      select: { id: true },
    });
    if (existing) {
      throw new AppError('BAD_REQUEST', 409, 'CONTRACT_ALREADY_SIGNED');
    }

    const verificationReference = `UOA-DT-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const created = await tx.organisationContractSignature.create({
      data: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        contractVersion: document.version,
        documentSha256: document.sha256,
        signedByUserId: params.callerUserId,
        signerRole: params.signerRole.trim(),
        authorityDeclared: true,
        scopeDeclared: true,
        signerVerifiedAt: kyc.verifiedAt,
        verificationReference,
      },
    });

    await tx.organisationContractSignRequest.updateMany({
      where: { orgId: params.orgId, contractKey: params.contractKey, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });

    await writeOrgAuditLog(
      {
        orgId: params.orgId,
        action: 'org_contract.signed',
        targetType: 'org_contract',
        targetId: created.id,
        actorUserId: params.callerUserId,
        metadata: {
          contractKey: params.contractKey,
          contractVersion: document.version,
          signerRole: created.signerRole,
          verificationReference,
        },
      },
      { prisma: tx },
    );

    return getOrgContractStatus(
      {
        orgId: params.orgId,
        contractKey: params.contractKey,
        callerUserId: params.callerUserId,
        config: params.config,
      },
      { prisma: tx },
    );
  });
}

export async function askOrgContractSigner(
  params: {
    orgId: string;
    contractKey: string;
    callerUserId: string;
    targetUserId: string;
    config?: RoleGrantsConfig;
  },
  deps?: { prisma?: ContractDb },
): Promise<OrgContractStatusResponse> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const document = getPublishedOrgContractDocument(params.contractKey);
  return runContractWriteTransaction(prisma, async (tx) => {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`SELECT id FROM organisations WHERE id = ${params.orgId} FOR UPDATE`;
    }
    await requireActiveOrgMembership(tx, params.orgId, params.callerUserId);

    const targetMembership = await tx.orgMember.findUnique({
      where: { orgId_userId: { orgId: params.orgId, userId: params.targetUserId } },
      select: { status: true, role: true },
    });
    if (!targetMembership || targetMembership.status !== 'ACTIVE' || targetMembership.role === GUEST_ROLE) {
      throw new AppError('NOT_FOUND', 404, 'USER_NOT_FOUND');
    }
    if (!canSignOrgContract(params.config, targetMembership.role)) {
      throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
    }

    const existing = await tx.organisationContractSignature.findFirst({
      where: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        contractVersion: document.version,
        revokedAt: null,
      },
      select: { id: true },
    });
    if (existing) {
      throw new AppError('BAD_REQUEST', 409, 'CONTRACT_ALREADY_SIGNED');
    }

    const req = await tx.organisationContractSignRequest.create({
      data: {
        orgId: params.orgId,
        contractKey: params.contractKey,
        requestedByUserId: params.callerUserId,
        requestedToUserId: params.targetUserId,
      },
    });

    await writeOrgAuditLog(
      {
        orgId: params.orgId,
        action: 'org_contract.sign_requested',
        targetType: 'org_contract',
        targetId: req.id,
        actorUserId: params.callerUserId,
        metadata: {
          contractKey: params.contractKey,
          requestedToUserId: params.targetUserId,
        },
      },
      { prisma: tx },
    );

    return getOrgContractStatus(
      {
        orgId: params.orgId,
        contractKey: params.contractKey,
        callerUserId: params.callerUserId,
        config: params.config,
      },
      { prisma: tx },
    );
  });
}
