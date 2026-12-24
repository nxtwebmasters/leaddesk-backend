import { prisma } from '../../common/prisma';
import { AuditService } from './audit.service';
import { MeetingsService } from '../meetings/meetings.service';
import { AttachmentsService } from '../attachments/attachments.service';
import {
  UpsertRetentionPolicyInput,
  ToggleLegalHoldInput,
  PurgeResult,
} from './compliance.types';

export class RetentionService {
  /**
   * Default template policies for enterprise compliance
   */
  private static defaultPolicies = [
    { entityType: 'AUDIT_LOGS', retentionDays: 2555, action: 'ARCHIVE', isActive: true, legalHold: false }, // 7 Years (SOC-2)
    { entityType: 'INTEGRATION_EVENTS', retentionDays: 90, action: 'DELETE', isActive: true, legalHold: false }, // 90 Days
    { entityType: 'INBOX_ITEMS', retentionDays: 365, action: 'DELETE', isActive: true, legalHold: false }, // 1 Year
    { entityType: 'TASKS', retentionDays: 730, action: 'ARCHIVE', isActive: true, legalHold: false }, // 2 Years
    { entityType: 'MEETINGS', retentionDays: 730, action: 'ARCHIVE', isActive: true, legalHold: false }, // 2 Years
  ];

  /**
   * List retention policies for an organization, auto-seeding defaults if not yet configured
   */
  public static async listPolicies(orgId: string) {
    let policies = await prisma.retentionPolicy.findMany({
      where: { orgId },
      orderBy: { entityType: 'asc' },
    });

    if (policies.length === 0) {
      // Seed default baseline policies
      await prisma.retentionPolicy.createMany({
        data: this.defaultPolicies.map((p) => ({
          orgId,
          ...p,
        })),
        skipDuplicates: true,
      });

      policies = await prisma.retentionPolicy.findMany({
        where: { orgId },
        orderBy: { entityType: 'asc' },
      });
    }

    return policies;
  }

  /**
   * Upsert an entity retention policy
   */
  public static async upsertPolicy(
    orgId: string,
    input: UpsertRetentionPolicyInput,
    actorId?: string | null
  ) {
    const policy = await prisma.retentionPolicy.upsert({
      where: {
        orgId_entityType: {
          orgId,
          entityType: input.entityType,
        },
      },
      update: {
        retentionDays: input.retentionDays,
        action: input.action,
        isActive: input.isActive,
        legalHold: input.legalHold,
      },
      create: {
        orgId,
        entityType: input.entityType,
        retentionDays: input.retentionDays,
        action: input.action,
        isActive: input.isActive,
        legalHold: input.legalHold,
      },
    });

    await AuditService.log({
      orgId,
      userId: actorId,
      action: 'RETENTION_POLICY_UPDATE',
      entityType: 'RetentionPolicy',
      entityId: policy.id,
      payload: {
        entityType: input.entityType,
        retentionDays: input.retentionDays,
        action: input.action,
        legalHold: input.legalHold,
      },
    });

    return policy;
  }

  /**
   * Toggle Legal Hold on an entity type (suspends all automatic purges during investigations/audits)
   */
  public static async toggleLegalHold(
    orgId: string,
    input: ToggleLegalHoldInput,
    actorId?: string | null
  ) {
    const policy = await prisma.retentionPolicy.findUnique({
      where: {
        orgId_entityType: {
          orgId,
          entityType: input.entityType,
        },
      },
    });

    let updated;
    if (policy) {
      updated = await prisma.retentionPolicy.update({
        where: { id: policy.id },
        data: { legalHold: input.legalHold },
      });
    } else {
      updated = await prisma.retentionPolicy.create({
        data: {
          orgId,
          entityType: input.entityType,
          retentionDays: 365,
          isActive: false, // releasing the hold must not start deletions nobody configured
          legalHold: input.legalHold,
        },
      });
    }

    await AuditService.log({
      orgId,
      userId: actorId,
      action: input.legalHold ? 'LEGAL_HOLD_APPLIED' : 'LEGAL_HOLD_RELEASED',
      entityType: 'RetentionPolicy',
      entityId: updated.id,
      payload: {
        entityType: input.entityType,
        legalHold: input.legalHold,
        reason: input.reason || 'Legal investigation / compliance hold requirement',
      },
    });

    return updated;
  }

  // ai_generated_code: Dry-run retention preview scoped strictly to orgId
  public static async previewPurge(orgId: string): Promise<PurgeResult[]> {
    return this.runPurge(orgId, null, true);
  }

  /**
   * Execute automated compliance retention purge
   */
  public static async runPurge(orgId: string, actorId?: string | null, dryRun = false): Promise<PurgeResult[]> {
    const policies = await prisma.retentionPolicy.findMany({
      where: { orgId, isActive: true },
    });

    const results: PurgeResult[] = [];

    for (const policy of policies) {
      // Strictly block purges if Legal Hold is enabled
      if (policy.legalHold) {
        continue;
      }

      const cutoffDate = new Date(Date.now() - policy.retentionDays * 24 * 60 * 60 * 1000);
      const purgedCount = await this.applyPolicy(orgId, policy.entityType, policy.action, cutoffDate, dryRun);

      if (purgedCount > 0) {
        results.push({
          entityType: policy.entityType,
          purgedCount,
          retentionDays: policy.retentionDays,
          cutoffDate,
        });

        if (!dryRun) {
          await AuditService.log({
            orgId,
            userId: actorId,
            action: 'DATA_RETENTION_PURGE',
            entityType: policy.entityType,
            payload: {
              purgedCount,
              action: policy.action,
              retentionDays: policy.retentionDays,
              cutoffDate: cutoffDate.toISOString(),
            },
          });
        }
      }
    }

    return results;
  }

  // ai_generated_code: Org-scoped ARCHIVE/DELETE for all five default retention entity types
  private static async applyPolicy(
    orgId: string,
    entityType: string,
    action: string,
    cutoffDate: Date,
    dryRun: boolean
  ): Promise<number> {
    const isDelete = action === 'DELETE';

    if (entityType === 'AUDIT_LOGS') {
      const where = { orgId, createdAt: { lt: cutoffDate }, archivedAt: null as Date | null };
      if (dryRun) return prisma.auditLog.count({ where: isDelete ? { orgId, createdAt: { lt: cutoffDate } } : where });
      if (isDelete) return AuditService.purgeBefore(orgId, cutoffDate);
      const archived = await prisma.auditLog.updateMany({ where, data: { archivedAt: new Date() } });
      return archived.count;
    }

    if (entityType === 'INTEGRATION_EVENTS') {
      const where = { orgId, createdAt: { lt: cutoffDate } };
      if (dryRun) return prisma.integrationEvent.count({ where });
      const deleted = await prisma.integrationEvent.deleteMany({ where });
      return deleted.count;
    }

    if (entityType === 'INBOX_ITEMS') {
      if (isDelete) {
        const where = { orgId, status: 'PROCESSED' as const, capturedAt: { lt: cutoffDate } };
        if (dryRun) return prisma.inboxItem.count({ where });
        const deleted = await prisma.inboxItem.deleteMany({ where });
        return deleted.count;
      }
      const where = { orgId, status: 'PROCESSED' as const, capturedAt: { lt: cutoffDate }, archivedAt: null as Date | null };
      if (dryRun) return prisma.inboxItem.count({ where });
      const archived = await prisma.inboxItem.updateMany({ where, data: { archivedAt: new Date() } });
      return archived.count;
    }

    if (entityType === 'TASKS') {
      if (isDelete) {
        const where = { orgId, updatedAt: { lt: cutoffDate }, status: { in: ['COMPLETED', 'CANCELLED'] as Array<'COMPLETED' | 'CANCELLED'> } };
        if (dryRun) return prisma.task.count({ where });
        const deleted = await AttachmentsService.withFileCleanup({ task: where }, () => prisma.task.deleteMany({ where }));
        return deleted.count;
      }
      const where = { orgId, updatedAt: { lt: cutoffDate }, archivedAt: null as Date | null, status: { in: ['COMPLETED', 'CANCELLED'] as Array<'COMPLETED' | 'CANCELLED'> } };
      if (dryRun) return prisma.task.count({ where });
      const archived = await prisma.task.updateMany({ where, data: { archivedAt: new Date() } });
      return archived.count;
    }

    if (entityType === 'MEETINGS') {
      if (isDelete) {
        const where = { orgId, startedAt: { lt: cutoffDate }, status: { in: ['COMPLETED', 'CANCELLED'] as Array<'COMPLETED' | 'CANCELLED'> } };
        if (dryRun) return prisma.meeting.count({ where });
        const expired = await prisma.meeting.findMany({ where, select: { id: true } });
        await MeetingsService.removeMemory(expired.map((m) => m.id));
        const deleted = await AttachmentsService.withFileCleanup({ meeting: where }, () => prisma.meeting.deleteMany({ where }));
        return deleted.count;
      }
      const where = {
        orgId,
        startedAt: { lt: cutoffDate },
        archivedAt: null as Date | null,
        status: { in: ['COMPLETED', 'CANCELLED'] as Array<'COMPLETED' | 'CANCELLED'> },
      };
      if (dryRun) return prisma.meeting.count({ where });
      const archived = await prisma.meeting.updateMany({ where, data: { archivedAt: new Date() } });
      return archived.count;
    }

    return 0;
  }
}
