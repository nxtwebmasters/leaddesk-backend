import { Prisma } from '@prisma/client';
import { AttachmentsService } from '../attachments/attachments.service';
import { prisma } from '../../common/prisma';
import { CreateNoteInput, UpdateNoteInput, NoteFilters } from './notes.types';
import { orgFilter } from '../../common/utils/org-scope';
import { getOrCreateTagIds } from '../../common/tags';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';

export class NotesService {
  public static async findNotes(userId: string, filters: NoteFilters, orgId?: string) {
    const where: Prisma.NoteWhereInput = {
      userId,
      ...orgFilter(orgId),
    };

    if (filters.isPinned !== undefined) {
      where.isPinned = filters.isPinned;
    }

    if (filters.tag) {
      where.tags = {
        some: {
          tag: {
            name: filters.tag.trim().toLowerCase(),
          },
        },
      };
    }

    if (filters.search) {
      where.OR = [
        { title: { contains: filters.search, mode: 'insensitive' } },
        { content: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    const [total, rawItems] = await Promise.all([
      prisma.note.count({ where }),
      prisma.note.findMany({
        where,
        orderBy: [{ isPinned: 'desc' }, { updatedAt: 'desc' }],
        skip: filters.offset,
        take: filters.limit,
        include: {
          tags: {
            include: {
              tag: true,
            },
          },
        },
      }),
    ]);

    const items = rawItems.map((note) => ({
      ...note,
      tags: note.tags.map((nt) => nt.tag.name),
    }));

    return {
      total,
      limit: filters.limit,
      offset: filters.offset,
      items,
    };
  }

  public static async getNoteById(userId: string, noteId: string, orgId?: string) {
    const note = await prisma.note.findFirst({
      where: { id: noteId, userId, ...orgFilter(orgId) },
      include: {
        tags: {
          include: {
            tag: true,
          },
        },
      },
    });

    if (!note) {
      return null;
    }

    return {
      ...note,
      tags: note.tags.map((nt) => nt.tag.name),
    };
  }

  public static async createNote(userId: string, data: CreateNoteInput, orgId?: string) {
    const tagIds = await getOrCreateTagIds(prisma, orgId, data.tags || []);

    const note = await prisma.note.create({
      data: {
        userId,
        orgId: orgId ?? null,
        title: data.title,
        content: data.content,
        isPinned: data.isPinned || false,
        sourceUrl: data.sourceUrl || null,
        tags: {
          create: tagIds.map((tagId) => ({ tagId })),
        },
      },
      include: {
        tags: {
          include: {
            tag: true,
          },
        },
      },
    });

    return {
      ...note,
      tags: note.tags.map((nt) => nt.tag.name),
    };
  }

  public static async updateNote(userId: string, noteId: string, data: UpdateNoteInput, orgId?: string, targetOrgId?: string) {
    const existing = await prisma.note.findFirst({
      where: { id: noteId, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return null;
    }

    const nextOrgId = targetOrgId !== undefined ? targetOrgId : existing.orgId;
    const result = await prisma.$transaction(async (tx) => {
      // Tags follow the note when it moves to another organization
      const tagNames =
        data.tags ??
        (nextOrgId !== existing.orgId
          ? (await tx.noteTag.findMany({ where: { noteId }, include: { tag: true } })).map((nt) => nt.tag.name)
          : undefined);
      if (tagNames !== undefined) {
        // Delete current tags
        await tx.noteTag.deleteMany({
          where: { noteId },
        });

        // Resolve tag IDs
        const tagIds = await getOrCreateTagIds(tx, nextOrgId, tagNames);

        // Reconnect tags
        for (const tagId of tagIds) {
          await tx.noteTag.create({
            data: {
              noteId,
              tagId,
            },
          });
        }
      }

      const updated = await tx.note.update({
        where: { id: noteId },
        data: {
          orgId: nextOrgId,
          title: data.title ?? undefined,
          content: data.content ?? undefined,
          isPinned: data.isPinned !== undefined ? data.isPinned : undefined,
          sourceUrl: data.sourceUrl !== undefined ? (data.sourceUrl || null) : undefined,
        },
        include: {
          tags: {
            include: {
              tag: true,
            },
          },
        },
      });

      return updated;
    });

    if (result.orgId !== existing.orgId) {
      await VectorMemoryService.removeEntities('NOTE', [noteId]);
    }

    return {
      ...result,
      tags: result.tags.map((nt) => nt.tag.name),
    };
  }

  public static async deleteNote(userId: string, noteId: string, orgId?: string) {
    const existing = await prisma.note.findFirst({
      where: { id: noteId, userId, ...orgFilter(orgId) },
    });

    if (!existing) {
      return false;
    }

    await VectorMemoryService.removeEntities('NOTE', [noteId]);
    await AttachmentsService.withFileCleanup({ noteId }, () => prisma.note.delete({ where: { id: noteId } }));

    return true;
  }

  public static async getTags(userId: string, orgId?: string) {
    // Return all tags associated with user's notes and their frequency
    const tags = await prisma.tag.findMany({
      where: {
        notes: {
          some: {
            note: {
              userId,
              ...orgFilter(orgId),
            },
          },
        },
      },
      include: {
        _count: {
          select: {
            notes: {
              where: {
                note: { userId, ...orgFilter(orgId) },
              },
            },
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    return tags.map((t) => ({
      name: t.name,
      count: t._count.notes,
    }));
  }
}
