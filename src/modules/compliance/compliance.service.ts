import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { AuditService } from './audit.service';
import { RequestExportInput, GdprForgetInput } from './compliance.types';
import { encryptSensitiveValue, decryptSensitiveValue } from '../../common/crypto';
import { getStorageProvider } from '../attachments/storage';
import { AttachmentsService } from '../attachments/attachments.service';

const MAX_EXPORT_RECORDS = 25_000;
const REDACTED = '[REDACTED_GDPR]';

// ai_generated_code: reads records in batches; a type that reaches the limit is named in the export
async function collectAllBatched<T extends { id: string }>(
  fetchBatch: (page: { take: number; skip?: number; cursor?: { id: string } }) => Promise<T[]>
): Promise<{ rows: T[]; limitReached: boolean }> {
  const rows: T[] = [];
  let cursorId: string | undefined;
  while (rows.length < MAX_EXPORT_RECORDS) {
    const batch = await fetchBatch({ take: 500, ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}) });
    rows.push(...batch);
    if (batch.length < 500) return { rows, limitReached: false };
    cursorId = batch[batch.length - 1].id;
  }
  return { rows, limitReached: true };
}

// A case-insensitive match is a pattern match in PostgreSQL, where _ and % are wildcards
function sameEmail(email: string) {
  return { equals: email.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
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
        assignedTasks,
        reminders,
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
          where: { orgId, OR: [{ userId: targetUserId }, { meeting: { userId: targetUserId } }] },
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
        prisma.task.findMany({
          where: { assigneeUserId: targetUserId, orgId },
          select: { id: true, title: true, status: true, priority: true, dueAt: true, createdAt: true },
        }),
        prisma.reminder.findMany({
          where: { userId: targetUserId, orgId },
          select: { id: true, title: true, remindAt: true, status: true },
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
        assignedTasks,
        reminders,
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
        aiPrReviewComments.length +
        assignedTasks.length +
        reminders.length;
    } else if (input.type === 'AUDIT_REPORT' || input.type === 'LEGAL_DISCOVERY') {
      const range = {
        ...(input.startDate ? { gte: new Date(input.startDate) } : {}),
        ...(input.endDate ? { lte: new Date(input.endDate) } : {}),
      };
      const where = { orgId, ...(input.startDate || input.endDate ? { createdAt: range } : {}) };
      const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

      const collections: Record<string, () => Promise<{ rows: any[]; limitReached: boolean }>> = {
        auditLogs: () => collectAllBatched((page) => prisma.auditLog.findMany({ where, orderBy, ...page })),
        decisions: () => collectAllBatched((page) => prisma.decision.findMany({ where, orderBy, ...page })),
      };
      if (input.type === 'LEGAL_DISCOVERY') {
        // Deleted tasks that can still be restored are evidence too
        const allTasks = { ...where, deletedAt: undefined };
        Object.assign(collections, {
          tasks: () => collectAllBatched((page) => prisma.task.findMany({ where: allTasks, include: { subtasks: true }, orderBy, ...page })),
          meetings: () => collectAllBatched((page) => prisma.meeting.findMany({ where, include: { actions: true }, orderBy, ...page })),
          notes: () => collectAllBatched((page) => prisma.note.findMany({ where, orderBy, ...page })),
          followUps: () => collectAllBatched((page) => prisma.followUp.findMany({ where, orderBy, ...page })),
          inboxItems: () => collectAllBatched((page) => prisma.inboxItem.findMany({ where, orderBy, ...page })),
          incidents: () => collectAllBatched((page) => prisma.incident.findMany({ where, orderBy, ...page })),
          deployments: () => collectAllBatched((page) => prisma.deployment.findMany({ where, orderBy, ...page })),
          attachments: async () => {
            const result = await collectAllBatched((page) => prisma.attachment.findMany({ where, orderBy, ...page }));
            return { ...result, rows: result.rows.map((a) => ({ ...a, sizeBytes: Number(a.sizeBytes) })) };
          },
        });
      }

      const limitsReached: string[] = [];
      const records: Record<string, any[]> = {};
      for (const [name, collect] of Object.entries(collections)) {
        const { rows, limitReached } = await collect();
        records[name] = rows;
        if (limitReached) limitsReached.push(name);
      }
      if (input.type === 'LEGAL_DISCOVERY') {
        records.members = await prisma.orgMembership.findMany({
          where: { orgId },
          select: {
            role: true,
            title: true,
            department: true,
            isActive: true,
            joinedAt: true,
            user: { select: { id: true, email: true, displayName: true } },
          },
        });
      }
      records.retentionPolicies = await prisma.retentionPolicy.findMany({ where: { orgId } });

      exportData = {
        meta: {
          exportType: input.type,
          orgId,
          generatedAt: new Date().toISOString(),
          requestedBy: requestedById,
          recordLimitPerType: MAX_EXPORT_RECORDS,
          limitsReached,
        },
        ...records,
      };
      recordCount = Object.values(records).reduce((sum, rows) => sum + rows.length, 0);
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

    return { ...finalizedRecord, storageKey: undefined };
  }

  // Called by the cleanup job. The record stays as evidence that the export was made.
  public static async removeExpiredExports(now: Date): Promise<void> {
    const expired = await prisma.complianceExport.findMany({
      where: { expiresAt: { lt: now }, storageKey: { not: null } },
      select: { id: true, storageKey: true },
    });
    for (const record of expired) {
      await getStorageProvider().delete(record.storageKey!);
      await prisma.complianceExport.update({
        where: { id: record.id },
        data: { storageKey: null, downloadUrl: null, status: 'EXPIRED' },
      });
    }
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

    const userId = input.targetUserId;
    if (membership.role === 'OWNER') {
      const requester = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId: requestedById } },
        select: { role: true, isActive: true },
      });
      if (!requester?.isActive || requester.role !== 'OWNER') {
        throw new Error('FORBIDDEN: Only an organization owner can erase another owner');
      }
      const otherOwners = await prisma.orgMembership.count({
        where: { orgId, role: 'OWNER', isActive: true, userId: { not: userId } },
      });
      if (otherOwners === 0) throw new Error('The only owner of an organization cannot be erased. Assign another owner first.');
    }
    if (await prisma.retentionPolicy.count({ where: { orgId, legalHold: true } })) {
      throw new Error('A legal hold is active. Release it before erasing personal data.');
    }

    // ai_generated_code: Check whether target user has active memberships in OTHER organizations
    const otherActiveMemberships = await prisma.orgMembership.count({
      where: { userId, orgId: { not: orgId }, isActive: true },
    });
    // A platform operator account is not tenant data
    const globallyRedacted = otherActiveMemberships === 0 && user.platformRole === 'NONE';

    const pseudonymId = crypto.randomBytes(4).toString('hex');
    const redactedEmail = `redacted-${pseudonymId}@privacy.leaddesk.internal`;
    const redactedName = `Redacted User (#${pseudonymId})`;
    const email = sameEmail(user.email);
    const owned = { orgId, userId };

    const [notes, meetings, decisions, attachments, exports, invitedMeetings, sameName] = await Promise.all([
      prisma.note.findMany({ where: owned, select: { id: true } }),
      prisma.meeting.findMany({ where: owned, select: { id: true } }),
      prisma.decision.findMany({ where: owned, select: { id: true } }),
      prisma.attachment.findMany({
        where: { userId, OR: [{ orgId }, { task: { orgId } }, { note: { orgId } }, { meeting: { orgId } }] },
        select: { id: true, storageKey: true },
      }),
      prisma.complianceExport.findMany({
        where: { orgId, type: 'GDPR_TAKEOUT' },
        select: { id: true, storageKey: true, filter: true, requestedById: true },
      }),
      prisma.$queryRaw<Array<{ id: string; participants: any }>>`
        SELECT "id", "participants" FROM "meetings"
        WHERE "orgId" = ${orgId}::uuid AND "userId" <> ${userId}::uuid
          AND position(lower(${user.email}) IN lower("participants"::text)) > 0
      `,
      prisma.orgMembership.count({
        where: { orgId, userId: { not: userId }, user: { displayName: user.displayName } },
      }),
    ]);
    const ownExports = exports.filter(
      (e) => ((e.filter as any)?.targetUserId || e.requestedById) === userId
    );
    const memoryIds = [...notes, ...meetings, ...decisions].map((r) => r.id);
    const mentionsUser = (value: unknown) => JSON.stringify(value).toLowerCase().includes(user.email.toLowerCase());

    const txOps: Prisma.PrismaPromise<unknown>[] = [
      // 1. End the membership in THIS organization only
      prisma.teamMembership.deleteMany({ where: { membershipId: membership.id } }),
      prisma.team.updateMany({ where: { leadUserId: userId, workspace: { orgId } }, data: { leadUserId: null } }),
      prisma.orgMembership.updateMany({ where: { reportsToId: membership.id }, data: { reportsToId: null } }),
      prisma.orgMembership.update({
        where: { id: membership.id },
        data: {
          isActive: false,
          role: 'MEMBER',
          grantedPermissions: [],
          revokedPermissions: [],
          title: null,
          department: null,
          externalId: null,
          reportsToId: null,
        },
      }),
      // 2. Work records of the organization stay, without the person
      prisma.task.updateMany({
        where: { orgId, OR: [{ assigneeUserId: userId }, { assigneeEmail: email }], deletedAt: undefined },
        data: { assigneeName: redactedName, assigneeEmail: null, assigneeUserId: null },
      }),
      prisma.task.updateMany({
        where: { ...owned, type: 'PERSONAL', deletedAt: undefined },
        data: { title: REDACTED, description: REDACTED },
      }),
      prisma.followUp.updateMany({
        where: owned,
        data: { contactName: redactedName, context: REDACTED, expectedOutcome: null },
      }),
      prisma.followUp.updateMany({ where: { orgId, contact: { email } }, data: { contactName: redactedName } }),
      prisma.note.updateMany({ where: owned, data: { title: REDACTED, content: REDACTED } }),
      prisma.meeting.updateMany({
        where: owned,
        data: { description: REDACTED, notesMarkdown: REDACTED, participants: Prisma.DbNull },
      }),
      ...invitedMeetings.map((m) =>
        prisma.meeting.update({
          where: { id: m.id },
          data: {
            participants: Array.isArray(m.participants)
              ? m.participants.map((p: Prisma.InputJsonValue) => (mentionsUser(p) ? redactedName : p))
              : Prisma.DbNull,
          },
        })
      ),
      prisma.decision.updateMany({ where: owned, data: { description: REDACTED, userId: null } }),
      prisma.pullRequestWatch.updateMany({ where: { orgId, authorEmail: email }, data: { authorEmail: null } }),
      prisma.intakeItem.updateMany({ where: { orgId, reporterEmail: email }, data: { reporterEmail: null, reporterName: redactedName } }),
      // 3. Personal records are removed
      prisma.contact.deleteMany({ where: { orgId, OR: [{ userId }, { email }] } }),
      prisma.inboxItem.deleteMany({ where: owned }),
      prisma.devExPulse.deleteMany({ where: owned }),
      prisma.reminder.deleteMany({ where: owned }),
      prisma.calendarEvent.deleteMany({ where: owned }),
      prisma.calendarConnection.deleteMany({ where: owned }),
      prisma.calendarSyncLink.deleteMany({ where: owned }),
      prisma.preMeetingDossier.deleteMany({ where: { orgId, OR: [{ userId }, { attendees: { has: user.email } }] } }),
      prisma.dailyCoachCache.deleteMany({ where: owned }),
      prisma.automationRule.deleteMany({ where: owned }),
      prisma.oneOnOneAgenda.deleteMany({ where: { orgId, OR: [{ leadId: userId }, { memberId: userId }] } }),
      prisma.memberEvidenceEntry.deleteMany({ where: { orgId, OR: [{ leadId: userId }, { memberId: userId }] } }),
      prisma.semanticMemory.deleteMany({ where: { orgId, OR: [{ ownerUserId: userId }, { entityId: { in: memoryIds } }] } }),
      prisma.attachment.deleteMany({ where: { id: { in: attachments.map((a) => a.id) } } }),
      prisma.complianceExport.deleteMany({ where: { id: { in: ownExports.map((e) => e.id) } } }),
      prisma.orgInvitation.deleteMany({ where: { orgId, email } }),
      prisma.emailDeliveryLog.deleteMany({ where: { orgId, toEmail: email } }),
    ];
    // A display name shared with another member cannot be attributed safely
    if (sameName === 0) {
      txOps.push(
        prisma.meetingAction.updateMany({
          where: { meeting: { orgId }, ownerName: user.displayName },
          data: { ownerName: redactedName },
        })
      );
    }

    // ai_generated_code: Only redact and deactivate global User account when no other active org memberships exist
    if (globallyRedacted) {
      txOps.push(
        prisma.user.update({
          where: { id: userId },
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
        prisma.refreshToken.deleteMany({ where: { userId } }),
        prisma.passwordResetToken.deleteMany({ where: { userId } }),
        prisma.emailVerificationToken.deleteMany({ where: { userId } }),
        prisma.ssoAuthCode.deleteMany({ where: { userId } }),
        prisma.pushSubscription.deleteMany({ where: { userId } }),
        prisma.mfaTrustedDevice.deleteMany({ where: { userId } }),
        prisma.appNotification.deleteMany({ where: { userId } }),
        prisma.notificationDeliveryLog.deleteMany({ where: { userId } }),
        prisma.notificationPreference.deleteMany({ where: { userId } })
      );
    }

    await prisma.$transaction(txOps);
    await AttachmentsService.deleteFiles([
      ...attachments.map((a) => a.storageKey),
      ...ownExports.flatMap((e) => (e.storageKey ? [e.storageKey] : [])),
    ]);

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
    const records = await prisma.complianceExport.findMany({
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
    return records.map((record) => ({ ...record, storageKey: undefined }));
  }
}
