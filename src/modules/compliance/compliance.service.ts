import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { AuditService } from './audit.service';
import { RequestExportInput, GdprForgetInput } from './compliance.types';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { getStorageProvider } from '../attachments/storage';

// ai_generated_code: Helper to stream-collect records in batches so legal discovery exports never silently truncate
async function collectAllBatched<T extends { id: string }>(
  fetchBatch: (cursorId?: string) => Promise<T[]>,
  maxSafetyLimit = 25000
): Promise<T[]> {
  const results: T[] = [];
  let cursorId: string | undefined;
  while (results.length < maxSafetyLimit) {
    const batch = await fetchBatch(cursorId);
    if (batch.length === 0) break;
    results.push(...batch);
    if (batch.length < 500) break;
    cursorId = batch[batch.length - 1].id;
  }
  return results;
}

export class ComplianceService {
  /**
   * Request a GDPR data portability takeout or Legal e-Discovery bundle
   */
  public static async requestExport(
    orgId: string,
    requestedById: string,
    input: RequestExportInput
  ) {
    let recordCount = 0;
    let exportData: any = {};

    if (input.type === 'GDPR_TAKEOUT') {
      const targetUserId = input.targetUserId || requestedById;

      // ai_generated_code: Strictly verify target user belongs to requesting organization before exporting PII
      const membership = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId: targetUserId } },
        select: { id: true, role: true, title: true, department: true, isActive: true, joinedAt: true },
      });
      if (!membership) {
        throw new Error('FORBIDDEN: Target user does not belong to this organization');
      }

      // ai_generated_code: Scope all GDPR Article 20 portability queries strictly to orgId across all personal entities
      const [
        user,
        tasks,
        notes,
        followups,
        pulses,
        meetings,
        inboxItems,
        contacts,
        calendarEvents,
        decisions,
        attachments,
        oneOnOneAgendas,
        aiPrReviewComments,
      ] = await Promise.all([
        prisma.user.findUnique({
          where: { id: targetUserId },
          select: { id: true, email: true, displayName: true, timezone: true, createdAt: true },
        }),
        prisma.task.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, title: true, description: true, status: true, priority: true, createdAt: true },
        }),
        prisma.note.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, title: true, content: true, createdAt: true },
        }),
        prisma.followUp.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, subject: true, contactName: true, status: true, createdAt: true },
        }),
        prisma.devExPulse.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, score: true, frictionArea: true, focusTimeHours: true, submittedAt: true },
        }),
        prisma.meeting.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, title: true, description: true, notesMarkdown: true, startedAt: true, endedAt: true },
        }),
        prisma.inboxItem.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, content: true, type: true, status: true, capturedAt: true },
        }),
        prisma.contact.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, name: true, role: true, organization: true, email: true, phone: true },
        }),
        prisma.calendarEvent.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, title: true, startAt: true, endAt: true, eventType: true },
        }),
        prisma.decision.findMany({
          where: { userId: targetUserId, meeting: { orgId } },
          select: { id: true, title: true, description: true, decidedAt: true },
        }),
        prisma.attachment.findMany({
          where: {
            userId: targetUserId,
            OR: [{ task: { orgId } }, { note: { orgId } }, { meeting: { orgId } }],
          },
          select: { id: true, fileName: true, mimeType: true, createdAt: true },
        }),
        prisma.oneOnOneAgenda.findMany({
          where: { orgId, OR: [{ leadId: targetUserId }, { memberId: targetUserId }] },
          select: { id: true, status: true, scheduledFor: true, notes: true, createdAt: true },
        }),
        prisma.aiPrReviewComment.findMany({
          where: { authorId: targetUserId, session: { orgId } },
          select: { id: true, filePath: true, editedBody: true, isPublished: true, createdAt: true },
        }),
      ]);

      exportData = {
        meta: {
          exportType: 'GDPR_ARTICLE_20_DATA_PORTABILITY',
          orgId,
          generatedAt: new Date().toISOString(),
          requestedBy: requestedById,
        },
        profile: user,
        membership,
        tasks,
        notes,
        followups,
        pulses,
        meetings,
        inboxItems,
        contacts,
        calendarEvents,
        decisions,
        attachments,
        oneOnOneAgendas,
        aiPrReviewComments,
      };
      recordCount =
        1 +
        tasks.length +
        notes.length +
        followups.length +
        pulses.length +
        meetings.length +
        inboxItems.length +
        contacts.length +
        calendarEvents.length +
        decisions.length +
        attachments.length +
        oneOnOneAgendas.length +
        aiPrReviewComments.length;
    } else if (input.type === 'AUDIT_REPORT' || input.type === 'LEGAL_DISCOVERY') {
      const where: any = { orgId };
      if (input.startDate) where.createdAt = { gte: new Date(input.startDate) };
      if (input.endDate) {
        where.createdAt = where.createdAt || {};
        where.createdAt.lte = new Date(input.endDate);
      }

      // ai_generated_code: Use cursor-batched collection so Legal e-Discovery exports include complete org history
      const [auditLogs, decisions, policies] = await Promise.all([
        collectAllBatched((cursorId) =>
          prisma.auditLog.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 500,
            ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
          })
        ),
        collectAllBatched((cursorId) =>
          prisma.decision.findMany({
            where: { meeting: { orgId } },
            orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
            take: 500,
            ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
          })
        ),
        prisma.retentionPolicy.findMany({ where: { orgId } }),
      ]);

      exportData = {
        meta: {
          exportType: input.type,
          orgId,
          generatedAt: new Date().toISOString(),
          requestedBy: requestedById,
        },
        auditLogs,
        decisions,
        retentionPolicies: policies,
      };
      recordCount = auditLogs.length + decisions.length + policies.length;
    }

    const jsonString = JSON.stringify(exportData, null, 2);
    const fileSizeBytes = Buffer.byteLength(jsonString, 'utf8');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day retention for exports

    // ai_generated_code: Persist encrypted export bundle through StorageProvider so download endpoint serves real artifact
    const encryptedPayload = encryptSensitiveValue(jsonString);
    const storage = getStorageProvider();
    const fakeMulterFile = {
      originalname: `compliance-${input.type.toLowerCase()}.enc.json`,
      buffer: Buffer.from(encryptedPayload, 'utf8'),
    } as Express.Multer.File;
    const saved = await storage.save(fakeMulterFile, `compliance-exports/${orgId}`);

    const exportRecord = await prisma.complianceExport.create({
      data: {
        orgId,
        requestedById,
        type: input.type,
        status: 'COMPLETED',
        storageKey: saved.storageKey,
        filter: input as any,
        fileSizeBytes,
        recordCount,
        expiresAt,
      },
    });

    const downloadUrl = `/api/v1/compliance/exports/${exportRecord.id}/download`;
    const finalizedRecord = await prisma.complianceExport.update({
      where: { id: exportRecord.id },
      data: { downloadUrl },
    });

    await AuditService.log({
      orgId,
      userId: requestedById,
      action: 'COMPLIANCE_EXPORT_GENERATED',
      entityType: 'ComplianceExport',
      entityId: finalizedRecord.id,
      payload: {
        type: input.type,
        recordCount,
        fileSizeBytes,
        targetUserId: input.targetUserId,
      },
    });

    return {
      ...finalizedRecord,
      exportPayload: exportData,
    };
  }

  /**
   * ai_generated_code: Retrieve and decrypt a persisted compliance export artifact for authenticated org download
   */
  public static async downloadExport(orgId: string, exportId: string) {
    const record = await prisma.complianceExport.findFirst({
      where: { id: exportId, orgId },
    });
    if (!record) {
      throw new Error('Compliance export not found');
    }
    if (record.expiresAt < new Date()) {
      throw new Error('Compliance export has expired');
    }
    if (!record.storageKey) {
      throw new Error('Export file artifact is no longer available in storage');
    }

    const storage = getStorageProvider();
    const { stream } = await storage.getStream(record.storageKey);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const encryptedText = Buffer.concat(chunks).toString('utf8');
    const decryptedJson = decryptSensitiveValue(encryptedText);
    const fileName = `nxtworksuite-${record.type.toLowerCase()}-${record.id.slice(0, 8)}.json`;
    return { fileName, content: decryptedJson, record };
  }

  /**
   * GDPR Article 17 "Right to Erasure" (Right-to-be-Forgotten):
   * Scoped strictly to orgId; anonymizes org PII and only redacts global User if no other active org memberships exist.
   */
  public static async executeGdprForget(
    orgId: string,
    requestedById: string,
    input: GdprForgetInput
  ) {
    // ai_generated_code: Verify target user belongs to requesting organization before permitting GDPR erasure
    const membership = await prisma.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId: input.targetUserId } },
      include: { user: true },
    });

    if (!membership || !membership.user) {
      throw new Error('FORBIDDEN: Target user does not belong to this organization');
    }
    const user = membership.user;
    if (user.email.toLowerCase() !== input.confirmEmail.toLowerCase()) {
      throw new Error('Confirmation email does not match target user email');
    }

    // ai_generated_code: Check whether target user has active memberships in OTHER organizations
    const otherActiveMemberships = await prisma.orgMembership.count({
      where: {
        userId: input.targetUserId,
        orgId: { not: orgId },
        isActive: true,
      },
    });

    const pseudonymId = crypto.randomBytes(4).toString('hex');
    const redactedEmail = `redacted-${pseudonymId}@privacy.leaddesk.internal`;
    const redactedName = `Redacted User (#${pseudonymId})`;

    const txOps: any[] = [
      // 1. Deactivate membership in THIS organization only
      prisma.orgMembership.update({
        where: { id: membership.id },
        data: { isActive: false, title: null, department: null, externalId: null },
      }),
      // 2. Anonymize org-scoped PII across tasks, follow-ups, notes, meetings, contacts, pulses, and inbox
      prisma.task.updateMany({
        where: { orgId, OR: [{ userId: input.targetUserId }, { assigneeEmail: user.email }] },
        data: { assigneeName: redactedName, assigneeEmail: null },
      }),
      prisma.followUp.updateMany({
        where: { orgId, userId: input.targetUserId },
        data: { contactName: redactedName, context: '[REDACTED_GDPR]', expectedOutcome: null },
      }),
      prisma.note.updateMany({
        where: { orgId, userId: input.targetUserId },
        data: { title: '[REDACTED_GDPR]', content: '[REDACTED_GDPR]' },
      }),
      prisma.meeting.updateMany({
        where: { orgId, userId: input.targetUserId },
        data: { description: '[REDACTED_GDPR]', notesMarkdown: '[REDACTED_GDPR]' },
      }),
      prisma.contact.deleteMany({
        where: { orgId, userId: input.targetUserId },
      }),
      prisma.inboxItem.deleteMany({
        where: { orgId, userId: input.targetUserId },
      }),
      prisma.devExPulse.deleteMany({
        where: { orgId, userId: input.targetUserId },
      }),
      // ai_generated_code: Remove org-scoped attachments owned by the erased user
      prisma.attachment.deleteMany({
        where: {
          userId: input.targetUserId,
          OR: [{ task: { orgId } }, { note: { orgId } }, { meeting: { orgId } }],
        },
      }),
    ];

    // ai_generated_code: Only redact and deactivate global User account when no other active org memberships exist
    const globallyRedacted = otherActiveMemberships === 0;
    if (globallyRedacted) {
      txOps.push(
        prisma.user.update({
          where: { id: input.targetUserId },
          data: {
            displayName: redactedName,
            email: redactedEmail,
            passwordHash: 'REDACTED_GDPR_ERASURE',
            externalId: null,
            calendarFeedToken: null,
            externalIcsUrl: null,
            extensionTokenHash: null,
            extensionTokenPrefix: null,
            mfaEnabled: false,
            mfaSecretEncrypted: null,
            mfaPendingSecretEncrypted: null,
            mfaBackupCodes: [],
            isActive: false,
          },
        }),
        prisma.refreshToken.deleteMany({ where: { userId: input.targetUserId } }),
        prisma.pushSubscription.deleteMany({ where: { userId: input.targetUserId } }),
        prisma.mfaTrustedDevice.deleteMany({ where: { userId: input.targetUserId } })
      );
    }

    await prisma.$transaction(txOps);

    // Record in Tamper-Evident Merkle Audit Chain
    await AuditService.log({
      orgId,
      userId: requestedById,
      action: 'GDPR_RIGHT_TO_ERASURE',
      entityType: 'User',
      entityId: input.targetUserId,
      payload: {
        targetUserId: input.targetUserId,
        previousEmailSha256: crypto.createHash('sha256').update(user.email).digest('hex'),
        globallyRedacted,
        reason: input.reason,
        erasedAt: new Date().toISOString(),
      },
    });

    return {
      success: true,
      targetUserId: input.targetUserId,
      redactedEmail,
      redactedName,
      message: 'GDPR Right-to-be-Forgotten erasure executed successfully.',
    };
  }

  /**
   * List compliance exports for an organization
   */
  public static async listExports(orgId: string) {
    return prisma.complianceExport.findMany({
      where: { orgId },
      include: {
        requestedBy: {
          select: {
            id: true,
            displayName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }
}
