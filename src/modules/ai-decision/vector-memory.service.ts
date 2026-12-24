import { prisma } from '../../common/prisma';
import { AiProviderService } from '../../common/ai/ai-provider.service';
import { IndexDocumentInput, VectorSearchResult } from './ai-decision.types';
import { chunkText } from './vector-memory-pure';
import { visibleMemorySql, visibleMemoryWhere } from './memory-visibility';

const PGVECTOR_DIM = 1536;

export class VectorMemoryService {
  private static readonly EMBEDDING_DIM = 64;

  /**
   * Deterministic high-dimensional vector embedding generator used only as an offline fallback.
   */
  public static generateEmbedding(text: string): number[] {
    const vector = new Array(this.EMBEDDING_DIM).fill(0);
    const cleaned = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
    const tokens = cleaned.split(/\s+/).filter((t) => t.length > 1);

    if (tokens.length === 0) {
      vector[0] = 1.0;
      return vector;
    }

    for (const token of tokens) {
      let hash = 0;
      for (let i = 0; i < token.length; i++) {
        hash = (hash << 5) - hash + token.charCodeAt(i);
        hash |= 0;
      }
      const idx = Math.abs(hash) % this.EMBEDDING_DIM;
      const weight = Math.log(1 + token.length);
      vector[idx] += weight;
    }

    let sumSquares = 0;
    for (let i = 0; i < this.EMBEDDING_DIM; i++) {
      sumSquares += vector[i] * vector[i];
    }
    const magnitude = Math.sqrt(sumSquares) || 1.0;
    for (let i = 0; i < this.EMBEDDING_DIM; i++) {
      vector[i] = parseFloat((vector[i] / magnitude).toFixed(6));
    }

    return vector;
  }

  public static cosineSimilarity(a: number[], b: number[]): number {
    if (!a?.length || !b?.length || a.length !== b.length) return 0;
    let dotProduct = 0;
    let magA = 0;
    let magB = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      magA += a[i] * a[i];
      magB += b[i] * b[i];
    }
    const denom = Math.sqrt(magA) * Math.sqrt(magB);
    if (!denom) return 0;
    return Math.max(0, Math.min(1.0, dotProduct / denom));
  }

  // ai_generated_code: Split documents into overlapping 500-800 token windows for chunked RAG
  public static chunkText(text: string, targetTokens = 650, overlapTokens = 80): string[] {
    return chunkText(text, targetTokens, overlapTokens);
  }

  private static padForPgvector(vector: number[]): number[] {
    if (vector.length === PGVECTOR_DIM) return vector;
    const padded = new Array(PGVECTOR_DIM).fill(0);
    for (let i = 0; i < Math.min(vector.length, PGVECTOR_DIM); i++) padded[i] = vector[i];
    return padded;
  }

  private static async embed(orgId: string, text: string): Promise<{ vector: number[]; model: string }> {
    const real = await AiProviderService.generateEmbeddingVector(text, orgId).catch(() => null);
    if (real?.vector?.length) {
      return { vector: real.vector, model: real.model };
    }
    return { vector: this.generateEmbedding(text), model: 'local-hash-64' };
  }

  public static async indexDocument(orgId: string, input: IndexDocumentInput & { visibility?: string; ownerUserId?: string | null }) {
    const textToEmbed = `${input.title}\n${input.content}`;
    const embedded = await this.embed(orgId, textToEmbed);
    const embedding = embedded.vector;
    const visibility = input.visibility || 'ORG';
    const ownerUserId = input.ownerUserId || null;

    let memory;
    if (input.entityId) {
      const existing = await prisma.semanticMemory.findFirst({
        where: { orgId, entityType: input.entityType, entityId: input.entityId },
      });
      if (existing) {
        memory = await prisma.semanticMemory.update({
          where: { id: existing.id },
          data: {
            title: input.title,
            content: input.content,
            embedding,
            embeddingModel: embedded.model,
            visibility,
            ownerUserId,
            metadata: input.metadata ?? undefined,
          },
        });
      }
    }

    if (!memory) {
      memory = await prisma.semanticMemory.create({
        data: {
          orgId,
          entityType: input.entityType,
          entityId: input.entityId || null,
          title: input.title,
          content: input.content,
          embedding,
          embeddingModel: embedded.model,
          visibility,
          ownerUserId,
          metadata: input.metadata ?? undefined,
        },
      });
    }

    await prisma.semanticMemoryChunk.deleteMany({ where: { memoryId: memory.id } });
    const chunks = this.chunkText(input.content);
    for (let i = 0; i < chunks.length; i++) {
      const chunkEmbed = await this.embed(orgId, chunks[i]);
      await prisma.semanticMemoryChunk.create({
        data: {
          memoryId: memory.id,
          chunkIndex: i,
          content: chunks[i],
          embedding: chunkEmbed.vector,
        },
      });
    }

    const padded = this.padForPgvector(embedding);
    await prisma.$executeRawUnsafe(
      `UPDATE "semantic_memories" SET "embeddingVec" = $1::vector WHERE id = $2::uuid`,
      `[${padded.join(',')}]`,
      memory.id
    ).catch(() => {});

    return memory;
  }

  public static async isPrivateToOther(
    orgId: string,
    entity: { entityType: string; entityId?: string | null },
    userId: string
  ): Promise<boolean> {
    const count = await prisma.semanticMemory.count({
      where: {
        orgId,
        entityType: entity.entityType,
        entityId: entity.entityId,
        visibility: 'PERSONAL',
        ownerUserId: { not: userId },
      },
    });
    return count > 0;
  }

  // ai_generated_code: drop memory when its source record is deleted or leaves the organization
  public static async removeEntities(entityType: 'MEETING' | 'NOTE' | 'DECISION', entityIds: string[]): Promise<void> {
    if (!entityIds.length) return;
    await prisma.semanticMemory.deleteMany({ where: { entityType, entityId: { in: entityIds } } });
  }

  /**
   * ai_generated_code: index a queued record from its current state, so a deleted, moved or private
   * record is never published by an older job payload.
   */
  public static async indexQueued(payload: any): Promise<void> {
    let visibility: string | undefined = payload.visibility;
    let ownerUserId: string | null = payload.ownerUserId || null;
    if (payload.entityType === 'MEETING' && payload.entityId) {
      const meeting = await prisma.meeting.findFirst({
        where: { id: payload.entityId, orgId: payload.orgId },
        select: { userId: true },
      });
      if (!meeting) return;
      visibility = 'PERSONAL';
      ownerUserId = meeting.userId;
    } else if (payload.entityType === 'DECISION' && payload.entityId) {
      const exists = await prisma.decision.count({ where: { id: payload.entityId } });
      if (!exists) return;
    }
    await this.indexDocument(payload.orgId, {
      entityType: payload.entityType,
      entityId: payload.entityId || null,
      title: payload.title,
      content: payload.content,
      metadata: payload.metadata || null,
      visibility,
      ownerUserId,
    });
  }

  public static async search(
    orgId: string,
    query: string,
    limit = 5,
    minSimilarity = 0.15,
    entityType?: string | null,
    viewerUserId?: string | null
  ): Promise<VectorSearchResult[]> {
    const queryEmbedding = (await this.embed(orgId, query)).vector;

    const where = visibleMemoryWhere(orgId, viewerUserId);
    if (entityType) where.entityType = entityType;

    const memories = await prisma.semanticMemory.findMany({
      where,
      include: { chunks: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    let bm25Ranks = new Map<string, number>();
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string; rank: number }>>(
        `SELECT id, ts_rank(to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", '')), plainto_tsquery('english', $1)) AS rank
         FROM "semantic_memories"
         WHERE "orgId" = $2::uuid
           AND ${visibleMemorySql('$3')}
           AND to_tsvector('english', coalesce("title", '') || ' ' || coalesce("content", '')) @@ plainto_tsquery('english', $1)
         ORDER BY rank DESC
         LIMIT 50`,
        query,
        orgId,
        viewerUserId || null
      );
      rows.forEach((row, idx) => bm25Ranks.set(row.id, 1 / (60 + idx)));
    } catch {
      bm25Ranks = new Map();
    }

    const scored = memories.map((mem) => {
      const chunkScores = (mem.chunks || []).map((chunk) => ({
        content: chunk.content,
        similarity: this.cosineSimilarity(queryEmbedding, chunk.embedding),
      }));
      const bestChunk = chunkScores.sort((a, b) => b.similarity - a.similarity)[0];
      const vectorScore = Math.max(this.cosineSimilarity(queryEmbedding, mem.embedding), bestChunk?.similarity || 0);
      const rrf = vectorScore + (bm25Ranks.get(mem.id) || 0);
      return {
        id: mem.id,
        entityType: mem.entityType,
        entityId: mem.entityId,
        title: mem.title,
        content: bestChunk?.content || mem.content,
        similarity: parseFloat(Math.min(1, rrf).toFixed(4)),
        metadata: mem.metadata,
        createdAt: mem.createdAt,
      };
    });

    return scored
      .filter((s) => s.similarity >= minSimilarity)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  }

  public static async syncCoreEntities(orgId: string): Promise<number> {
    const [decisions, incidents, notes, meetings] = await Promise.all([
      prisma.decision.findMany({
        where: { orgId },
        take: 50,
      }),
      prisma.incident.findMany({
        where: { orgId },
        take: 50,
      }),
      prisma.note.findMany({
        where: { orgId },
        take: 50,
      }),
      prisma.meeting.findMany({
        where: { orgId },
        include: { actions: true },
        orderBy: { startedAt: 'desc' },
        take: 30,
      }),
    ]);

    let indexedCount = 0;

    for (const d of decisions) {
      await this.indexDocument(orgId, {
        entityType: 'DECISION',
        entityId: d.id,
        title: d.title,
        content: d.description || d.title,
        metadata: { decidedAt: d.decidedAt },
        visibility: 'ORG',
      });
      indexedCount++;
    }

    for (const inc of incidents) {
      const content = `Incident: ${inc.title}. Service: ${inc.serviceName}. Severity: ${inc.severity}. Status: ${inc.status}. Root Cause: ${inc.rootCause || 'N/A'}. Recovery Time: ${inc.recoveryTimeMinutes || 0} minutes.`;
      await this.indexDocument(orgId, {
        entityType: 'INCIDENT',
        entityId: inc.id,
        title: inc.title,
        content,
        metadata: { serviceName: inc.serviceName, severity: inc.severity },
        visibility: 'ORG',
      });
      indexedCount++;
    }

    for (const n of notes) {
      await this.indexDocument(orgId, {
        entityType: 'NOTE',
        entityId: n.id,
        title: n.title,
        content: n.content,
        metadata: { updatedAt: n.updatedAt },
        visibility: 'PERSONAL',
        ownerUserId: n.userId,
      });
      indexedCount++;
    }

    for (const m of meetings) {
      const actionSummary = m.actions
        .slice(0, 10)
        .map((a) => `${a.isCompleted ? '[Done]' : '[Open]'} ${a.title}`)
        .join('; ');
      const content = [
        m.description ? `Description: ${m.description}` : '',
        m.notesMarkdown ? `Notes: ${m.notesMarkdown}` : '',
        actionSummary ? `Actions: ${actionSummary}` : '',
      ]
        .filter(Boolean)
        .join('\n') || m.title;

      await this.indexDocument(orgId, {
        entityType: 'MEETING',
        entityId: m.id,
        title: m.title,
        content,
        metadata: { startedAt: m.startedAt },
        visibility: 'PERSONAL',
        ownerUserId: m.userId,
      });
      indexedCount++;
    }

    return indexedCount;
  }
}
