import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { getStorageProvider } from './storage';
import { AttachmentDto, AttachmentQuery } from './attachments.types';
import { orgFilter } from '../../common/utils/org-scope';

const LINK_TTL_MS = 15 * 60 * 1000;

export class AttachmentsService {
  private static storage = getStorageProvider();

  // ai_generated_code: browser links carry a short-lived signature for one file and one user instead of an access token
  private static signature(attachmentId: string, userId: string, expires: string): string {
    return crypto
      .createHmac('sha256', env.JWT_ACCESS_SECRET)
      .update(`attachment:${attachmentId}:${userId}:${expires}`)
      .digest('base64url');
  }

  private static signLink(attachmentId: string, userId: string): string {
    const expires = String(Date.now() + LINK_TTL_MS);
    return `${userId}.${expires}.${this.signature(attachmentId, userId, expires)}`;
  }

  public static verifyLink(attachmentId: string, link: string): string | null {
    const [userId, expires, signature] = link.split('.');
    if (!userId || !signature || !(Number(expires) > Date.now())) return null;
    const expected = Buffer.from(this.signature(attachmentId, userId, expires));
    const given = Buffer.from(signature);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? userId : null;
  }

  // ai_generated_code: run a permanent deletion and then remove the stored files of the deleted attachments
  public static async withFileCleanup<T>(where: Prisma.AttachmentWhereInput, removeRecords: () => Promise<T>): Promise<T> {
    const files = await prisma.attachment.findMany({ where, select: { storageKey: true } });
    const result = await removeRecords();
    await this.deleteFiles(files.map((f) => f.storageKey));
    return result;
  }

  public static async deleteFiles(storageKeys: string[]): Promise<void> {
    for (const key of storageKeys) {
      await this.storage
        .delete(key)
        .catch((err) => console.error(`Stored file ${key} could not be removed:`, err.message));
    }
  }

  private static scopedWhere(userId: string, orgId: string, extra: Record<string, unknown> = {}) {
    return {
      userId,
      ...extra,
      OR: [
        { orgId },
        {
          orgId: null,
          OR: [{ task: { orgId } }, { note: { orgId } }, { meeting: { orgId } }],
        },
      ],
    };
  }

  public static async createAttachment(
    userId: string,
    file: Express.Multer.File,
    entityLinks: { taskId?: string; noteId?: string; meetingId?: string },
    orgId?: string
  ): Promise<AttachmentDto> {
    const scoped = orgFilter(orgId);
    const { taskId, noteId, meetingId } = entityLinks;

    if (taskId) {
      const task = await prisma.task.findFirst({ where: { id: taskId, userId, ...scoped } });
      if (!task) {
        throw new Error('Linked Task not found or not owned by user');
      }
    }

    if (noteId) {
      const note = await prisma.note.findFirst({ where: { id: noteId, userId, ...scoped } });
      if (!note) {
        throw new Error('Linked Note not found or not owned by user');
      }
    }

    if (meetingId) {
      const meeting = await prisma.meeting.findFirst({ where: { id: meetingId, userId, ...scoped } });
      if (!meeting) {
        throw new Error('Linked Meeting not found or not owned by user');
      }
    }

    let prefix = 'general';
    if (taskId) prefix = 'tasks';
    else if (noteId) prefix = 'notes';
    else if (meetingId) prefix = 'meetings';

    const saveResult = await this.storage.save(file, prefix);

    const record = await prisma.attachment.create({
      data: {
        fileName: file.originalname || 'attachment',
        mimeType: file.mimetype || 'application/octet-stream',
        sizeBytes: BigInt(saveResult.sizeBytes),
        storageKey: saveResult.storageKey,
        userId,
        orgId: scoped.orgId,
        taskId: taskId || null,
        noteId: noteId || null,
        meetingId: meetingId || null,
      },
    });

    return this.mapToDto(record);
  }

  public static async getAttachments(userId: string, query: AttachmentQuery, orgId?: string): Promise<AttachmentDto[]> {
    const scoped = orgFilter(orgId);
    const extra: Record<string, unknown> = {};
    if (query.taskId) extra.taskId = query.taskId;
    if (query.noteId) extra.noteId = query.noteId;
    if (query.meetingId) extra.meetingId = query.meetingId;

    const list = await prisma.attachment.findMany({
      where: this.scopedWhere(userId, scoped.orgId, extra),
      orderBy: { createdAt: 'desc' },
    });

    return list.map((a) => this.mapToDto(a));
  }

  public static async getAttachmentById(userId: string, attachmentId: string, orgId?: string): Promise<AttachmentDto> {
    const scoped = orgFilter(orgId);
    const record = await prisma.attachment.findFirst({
      where: this.scopedWhere(userId, scoped.orgId, { id: attachmentId }),
    });

    if (!record) {
      throw new Error('Attachment not found');
    }

    return this.mapToDto(record);
  }

  // The signed link names the user, so the current membership is checked on every download
  public static async getAttachmentStream(userId: string, attachmentId: string) {
    const record = await prisma.attachment.findFirst({
      where: { id: attachmentId, userId },
      include: {
        task: { select: { orgId: true } },
        note: { select: { orgId: true } },
        meeting: { select: { orgId: true } },
      },
    });

    if (!record) {
      throw new Error('Attachment not found');
    }

    const orgId = record.orgId || record.task?.orgId || record.note?.orgId || record.meeting?.orgId;
    if (orgId) {
      const membership = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId } },
        include: { organization: { select: { status: true } } },
      });
      if (!membership?.isActive || membership.organization.status === 'SUSPENDED') {
        throw new Error('Attachment not found');
      }
    }

    const streamResult = await this.storage.getStream(record.storageKey);
    return {
      stream: streamResult.stream,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: streamResult.sizeBytes,
    };
  }

  public static async deleteAttachment(userId: string, attachmentId: string, orgId?: string): Promise<void> {
    const scoped = orgFilter(orgId);
    const record = await prisma.attachment.findFirst({
      where: this.scopedWhere(userId, scoped.orgId, { id: attachmentId }),
    });

    if (!record) {
      throw new Error('Attachment not found');
    }

    await prisma.attachment.delete({
      where: { id: attachmentId },
    });
    await this.deleteFiles([record.storageKey]);
  }

  private static mapToDto(record: any): AttachmentDto {
    const link = this.signLink(record.id, record.userId);
    return {
      id: record.id,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: Number(record.sizeBytes),
      storageKey: record.storageKey,
      createdAt: record.createdAt,
      userId: record.userId,
      taskId: record.taskId,
      noteId: record.noteId,
      meetingId: record.meetingId,
      downloadUrl: `/api/v1/attachments/${record.id}/download?link=${link}`,
      viewUrl: `/api/v1/attachments/${record.id}/view?link=${link}`,
    };
  }
}
