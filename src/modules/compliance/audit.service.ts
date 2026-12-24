// ai_generated_code: Transactional, concurrency-safe Tamper-Evident Merkle Audit Trail with recursive canonical JSON & cursor streaming verification
import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { ListAuditLogsQuery, MerkleVerificationResult } from './compliance.types';

export interface CreateAuditLogParams {
  orgId: string;
  userId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  payload?: any;
}

const GENESIS_PREV_HASH = 'GENESIS_BLOCK_00000000000000000000000000000000000000000000000000000000';

// ai_generated_code: Recursively sort object keys so PostgreSQL JSONB key reordering never causes false tamper alerts
function canonicalizeValue(val: any): any {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map((item) => canonicalizeValue(item));
  if (typeof val === 'object') {
    const sorted: Record<string, any> = {};
    for (const key of Object.keys(val).sort()) {
      if (val[key] !== undefined) {
        sorted[key] = canonicalizeValue(val[key]);
      }
    }
    return sorted;
  }
  return val;
}

export class AuditService {
  /**
   * Deterministically stringify nested objects with recursively sorted keys for consistent hashing
   */
  public static canonicalJson(obj: any): string {
    if (obj === null || obj === undefined) return '{}';
    return JSON.stringify(canonicalizeValue(obj));
  }

  /**
   * Compute cryptographic SHA-256 hash for a Merkle chain block
   */
  public static computeBlockHash(
    prevHash: string,
    orgId: string,
    action: string,
    entityType: string,
    entityId: string | null | undefined,
    createdAt: Date,
    payload: any
  ): string {
    const rawContent = [
      prevHash,
      orgId,
      action,
      entityType,
      entityId || '',
      createdAt.toISOString(),
      this.canonicalJson(payload),
    ].join('|');

    return crypto.createHash('sha256').update(rawContent).digest('hex');
  }

  /**
   * ai_generated_code: Append an audit block inside a per-org PostgreSQL advisory-locked transaction to guarantee linear Merkle chain integrity under concurrency
   */
  public static async log(params: CreateAuditLogParams) {
    const { orgId, userId, action, entityType, entityId, ipAddress, userAgent, payload } = params;
    const normalizedPayload = payload === undefined ? null : canonicalizeValue(payload);

    return prisma.$transaction(async (tx) => {
      // Serialize appends per organization across all backend instances
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId}))`;

      const latestLog = await tx.auditLog.findFirst({
        where: { orgId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { hash: true, createdAt: true },
      });

      const checkpoint = latestLog ? null : await tx.auditCheckpoint.findUnique({ where: { orgId } });
      const prevHash = latestLog?.hash ?? checkpoint?.lastHash ?? GENESIS_PREV_HASH;
      // Ensure strictly monotonic timestamp so ORDER BY createdAt ASC is deterministic
      const nowMs = Date.now();
      const prevMs = (latestLog?.createdAt ?? checkpoint?.lastCreatedAt)?.getTime() ?? 0;
      const now = new Date(nowMs <= prevMs ? prevMs + 1 : nowMs);

      const hash = this.computeBlockHash(
        prevHash,
        orgId,
        action,
        entityType,
        entityId,
        now,
        normalizedPayload
      );

      return tx.auditLog.create({
        data: {
          orgId,
          userId: userId || null,
          action,
          entityType,
          entityId: entityId || null,
          ipAddress: ipAddress || null,
          userAgent: userAgent || null,
          payload: normalizedPayload,
          prevHash,
          hash,
          createdAt: now,
        },
      });
    });
  }

  /**
   * ai_generated_code: Safe best-effort audit wrapper for non-blocking security event logging
   */
  public static async logSafe(params: CreateAuditLogParams): Promise<void> {
    try {
      await this.log(params);
    } catch (err) {
      console.error('[AuditService.logSafe Error]', err);
    }
  }

  // ai_generated_code: remove old entries and keep the hash of the last one, so the remaining chain can still be verified
  public static async purgeBefore(orgId: string, cutoff: Date): Promise<number> {
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgId}))`;
        const last = await tx.auditLog.findFirst({
          where: { orgId, createdAt: { lt: cutoff } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { hash: true, createdAt: true },
        });
        if (!last) return 0;
        const { count } = await tx.auditLog.deleteMany({ where: { orgId, createdAt: { lte: last.createdAt } } });
        const data = { lastHash: last.hash, lastCreatedAt: last.createdAt };
        await tx.auditCheckpoint.upsert({
          where: { orgId },
          create: { orgId, ...data, purgedCount: count },
          update: { ...data, purgedCount: { increment: count } },
        });
        return count;
      },
      { timeout: 120_000 }
    );
  }

  /**
   * ai_generated_code: Verify cryptographic Merkle chain integrity in bounded cursor-paginated batches (O(1) memory)
   */
  public static async verifyIntegrity(orgId: string): Promise<MerkleVerificationResult> {
    const batchSize = 1000;
    let cursorId: string | undefined;
    let checkedRecords = 0;
    const checkpoint = await prisma.auditCheckpoint.findUnique({ where: { orgId } });
    let expectedPrevHash = checkpoint?.lastHash ?? GENESIS_PREV_HASH;

    while (true) {
      const batch = await prisma.auditLog.findMany({
        where: { orgId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      });

      if (batch.length === 0) break;

      for (const current of batch) {
        if (current.prevHash !== expectedPrevHash) {
          return {
            isValid: false,
            checkedRecords,
            breachedRecordId: current.id,
            error: `Chain broken at record #${checkedRecords + 1} (${current.id}): prevHash mismatch. Expected ${expectedPrevHash.substring(0, 16)}..., got ${current.prevHash.substring(0, 16)}...`,
          };
        }

        const recomputed = this.computeBlockHash(
          current.prevHash,
          current.orgId,
          current.action,
          current.entityType,
          current.entityId,
          current.createdAt,
          current.payload
        );

        if (current.hash !== recomputed) {
          return {
            isValid: false,
            checkedRecords,
            breachedRecordId: current.id,
            error: `Payload tampering detected at record #${checkedRecords + 1} (${current.id}): Hash signature invalid. Expected ${recomputed.substring(0, 16)}..., got stored hash ${current.hash.substring(0, 16)}...`,
          };
        }

        expectedPrevHash = current.hash;
        checkedRecords++;
      }

      if (batch.length < batchSize) break;
      cursorId = batch[batch.length - 1].id;
    }

    return {
      isValid: true,
      checkedRecords,
      purgedRecords: checkpoint?.purgedCount ?? 0,
    };
  }

  /**
   * Filter and list audit logs
   */
  public static async listLogs(orgId: string, query: ListAuditLogsQuery) {
    const where: any = { orgId };

    if (query.action) where.action = query.action;
    if (query.entityType) where.entityType = query.entityType;
    if (query.userId) where.userId = query.userId;

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) where.createdAt.lte = new Date(query.endDate);
    }

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              displayName: true,
              email: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit,
        skip: query.offset,
      }),
      prisma.auditLog.count({ where }),
    ]);

    return {
      logs,
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }
}
