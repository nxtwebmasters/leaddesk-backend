import { prisma } from '../../common/prisma';
import { getStorageProvider } from './storage';
import { AttachmentDto, AttachmentQuery } from './attachments.types';
import { orgFilter } from '../../common/utils/org-scope';

export class AttachmentsService {
  private static storage = getStorageProvider();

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

  public static async getAttachmentStream(userId: string, attachmentId: string, orgId?: string) {
    const record = orgId
      ? await prisma.attachment.findFirst({
          where: this.scopedWhere(userId, orgFilter(orgId).orgId, { id: attachmentId }),
        })
      : await prisma.attachment.findFirst({
          where: { id: attachmentId, userId },
          include: {
            organization: { select: { status: true } },
            task: { select: { orgId: true } },
            note: { select: { orgId: true } },
            meeting: { select: { orgId: true } },
          },
        });

    if (!record) {
      throw new Error('Attachment not found');
    }

    if (!orgId) {
      const inferredOrgId = record.orgId || (record as any).task?.orgId || (record as any).note?.orgId || (record as any).meeting?.orgId;
      if (inferredOrgId) {
        const membership = await prisma.orgMembership.findUnique({
          where: { orgId_userId: { orgId: inferredOrgId, userId } },
          include: { organization: { select: { status: true } } },
        });
        if (!membership?.isActive || membership.organization.status === 'SUSPENDED') {
          throw new Error('Attachment not found');
        }
      }
    }

    const streamResult = await this.storage.getStream(record.storageKey);
    return {
      stream: streamResult.stream,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: Number(record.sizeBytes),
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

    try {
      await this.storage.delete(record.storageKey);
    } catch (err) {
      console.warn(`Warning: Could not remove file from storage for attachment ${attachmentId}:`, err);
    }

    await prisma.attachment.delete({
      where: { id: attachmentId },
    });
  }

  private static mapToDto(record: any): AttachmentDto {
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
      downloadUrl: `/api/v1/attachments/${record.id}/download`,
      viewUrl: `/api/v1/attachments/${record.id}/view`,
    };
  }
}
