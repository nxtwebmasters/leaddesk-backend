import { prisma } from '../../common/prisma';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';
import { visibleMemoryWhere } from '../ai-decision/memory-visibility';
import {
  chunkMarkdownDocumentPure,
  redactSecretsPure,
  scoreKnowledgeRelevancePure,
} from './pr-review-utils';
import { SolutionKnowledgeMatch } from './pr-review.types';
import { VcsProviderService } from './vcs-provider.service';

const ENGINEERING_KB_TYPES = [
  'BUSINESS_PLAN',
  'SOLUTION_PLAN',
  'REPO_DOC',
  'RFC',
  'DECISION',
  'NOTE',
];

const DEFAULT_DOC_PATHS = [
  'README.md',
  'ARCHITECTURE.md',
  'CONTRIBUTING.md',
  'docs',
  'solution-plan',
  'leaddesk-doc/docs',
  'leaddesk-doc/solution-plan',
];

export class SolutionKnowledgeService {
  /**
   * Lists Solution/Business Plans, ADRs, RFCs, Notes, and Synced Repo Docs in SemanticMemory.
   */
  public static async listDocs(orgId: string, repository?: string) {
    const rows = await prisma.semanticMemory.findMany({
      where: {
        ...visibleMemoryWhere(orgId),
        entityType: { in: ENGINEERING_KB_TYPES },
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 250,
    });

    const formatted = rows.map((r) => {
      const meta = (r.metadata as any) || {};
      return {
        id: r.id,
        entityType: r.entityType,
        entityId: r.entityId,
        title: r.title,
        content: r.content,
        excerpt: r.content.length > 260 ? `${r.content.slice(0, 260)}...` : r.content,
        repository: String(meta.repository || '*'),
        sourceRef: meta.filePath || meta.source || null,
        pinned: Boolean(meta.pinned),
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        commitSha: meta.commitSha || null,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt,
      };
    });

    if (repository && repository !== '*') {
      const target = repository.toLowerCase();
      return formatted.filter(
        (d) => d.repository === '*' || d.repository.toLowerCase() === target
      );
    }

    return formatted;
  }

  /**
   * Creates or updates a Solution Plan, Business Plan, RFC, Decision, or Note in SemanticMemory.
   * Large markdown documents are automatically chunked by heading so embeddings stay accurate.
   */
  public static async upsertDoc(
    orgId: string,
    userId: string | undefined,
    input: {
      id?: string;
      entityType: string;
      title: string;
      content: string;
      repository: string;
      pinned: boolean;
      tags?: string[];
    }
  ) {
    const safeTitle = redactSecretsPure(input.title.trim());
    const safeContent = redactSecretsPure(input.content.trim());
    const repo = input.repository.trim() || '*';
    const meta = {
      repository: repo,
      pinned: input.pinned,
      tags: input.tags || [],
      source: 'MANUAL_KB',
      updatedBy: userId || null,
      updatedAt: new Date().toISOString(),
    };

    if (input.id) {
      const existing = await prisma.semanticMemory.findFirst({
        where: { ...visibleMemoryWhere(orgId), id: input.id },
      });
      if (!existing) throw new Error('Knowledge base document not found');

      const embedding = VectorMemoryService.generateEmbedding(`${safeTitle}\n${safeContent}`);
      const updated = await prisma.semanticMemory.update({
        where: { id: existing.id },
        data: {
          entityType: input.entityType,
          title: safeTitle,
          content: safeContent.slice(0, 12000),
          embedding,
          metadata: meta,
        },
      });
      return [updated];
    }

    const sections = chunkMarkdownDocumentPure(safeTitle, safeContent, 4500);
    const createdOrUpdated = [];

    for (let idx = 0; idx < sections.length; idx++) {
      const sec = sections[idx];
      const entityKey = `kb:${repo}:${safeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}:${idx}`;
      const existing = await prisma.semanticMemory.findFirst({
        where: {
          ...visibleMemoryWhere(orgId),
          entityType: input.entityType,
          title: sec.sectionTitle,
        },
      });

      const embedding = VectorMemoryService.generateEmbedding(`${sec.sectionTitle}\n${sec.content}`);
      if (existing) {
        createdOrUpdated.push(
          await prisma.semanticMemory.update({
            where: { id: existing.id },
            data: {
              content: sec.content,
              embedding,
              metadata: { ...meta, entityKey, sectionIndex: idx },
            },
          })
        );
      } else {
        createdOrUpdated.push(
          await prisma.semanticMemory.create({
            data: {
              orgId,
              entityType: input.entityType,
              title: sec.sectionTitle,
              content: sec.content,
              embedding,
              metadata: { ...meta, entityKey, sectionIndex: idx },
            },
          })
        );
      }
    }

    return createdOrUpdated;
  }

  public static async deleteDoc(orgId: string, docId: string) {
    const existing = await prisma.semanticMemory.findFirst({
      where: { ...visibleMemoryWhere(orgId), id: docId },
    });
    if (!existing) throw new Error('Knowledge base document not found');
    await prisma.semanticMemory.delete({ where: { id: existing.id } });
  }

  /**
   * Crawls configured markdown/doc paths from a connected Bitbucket/GitHub/GitLab repository
   * and indexes/refreshes their sections into SemanticMemory for PR reviews.
   */
  public static async syncRepoDocs(params: {
    orgId: string;
    integrationId: string;
    repository: string;
    branch?: string;
    paths?: string[];
  }): Promise<{ syncedSections: number; filesIndexed: string[]; commitSha: string }> {
    const { orgId, integrationId, repository, branch, paths } = params;
    const integration = await prisma.integration.findFirst({
      where: { id: integrationId, orgId },
    });
    if (!integration) throw new Error('Integration not found');
    if (!VcsProviderService.isSupportedProvider(integration.provider)) {
      throw new Error(`Unsupported repository integration provider: ${integration.provider}`);
    }

    const policy = await prisma.aiPrReviewPolicy.findUnique({
      where: { orgId_repository: { orgId, repository } },
    });
    const orgPolicy = policy
      ? policy
      : await prisma.aiPrReviewPolicy.findUnique({
          where: { orgId_repository: { orgId, repository: '*' } },
        });

    const targetPaths = paths?.length
      ? paths
      : orgPolicy?.knowledgeBasePaths?.length
        ? orgPolicy.knowledgeBasePaths
        : DEFAULT_DOC_PATHS;

    const ref = branch?.trim() || 'HEAD';
    const candidateFiles = new Set<string>();

    for (const p of targetPaths) {
      const clean = p.replace(/^\/+|\/+$/g, '');
      if (!clean) continue;
      if (/\.(md|markdown|txt)$/i.test(clean)) {
        candidateFiles.add(clean);
      } else {
        const entries = await VcsProviderService.listDirectory(integration, repository, ref, clean);
        for (const entry of entries) {
          if (/\.(md|markdown|txt)$/i.test(entry)) {
            candidateFiles.add(entry);
          } else if (!entry.includes('.')) {
            // One level deeper for folders like docs/architecture/
            const nested = await VcsProviderService.listDirectory(integration, repository, ref, entry);
            for (const sub of nested) {
              if (/\.(md|markdown|txt)$/i.test(sub)) candidateFiles.add(sub);
            }
          }
        }
      }
    }

    const filesIndexed: string[] = [];
    let syncedSections = 0;

    for (const filePath of Array.from(candidateFiles).slice(0, 20)) {
      const fetched = await VcsProviderService.getRepositoryFile(
        integration,
        repository,
        ref,
        filePath,
        32000
      );
      if (!fetched?.content?.trim()) continue;

      filesIndexed.push(filePath);
      const safeContent = redactSecretsPure(fetched.content);
      const sections = chunkMarkdownDocumentPure(filePath, safeContent, 4500);

      for (let idx = 0; idx < sections.length; idx++) {
        const sec = sections[idx];
        const embedding = VectorMemoryService.generateEmbedding(`${sec.sectionTitle}\n${sec.content}`);
        const existing = await prisma.semanticMemory.findFirst({
          where: {
            orgId,
            entityType: 'REPO_DOC',
            title: `${repository}: ${sec.sectionTitle}`,
          },
        });

        const metadata = {
          repository,
          filePath,
          commitSha: ref,
          sectionIndex: idx,
          pinned: /solution|architecture|business|readme/i.test(filePath),
          source: 'REPO_SYNC',
          syncedAt: new Date().toISOString(),
        };

        if (existing) {
          await prisma.semanticMemory.update({
            where: { id: existing.id },
            data: {
              content: sec.content,
              embedding,
              metadata,
            },
          });
        } else {
          await prisma.semanticMemory.create({
            data: {
              orgId,
              entityType: 'REPO_DOC',
              title: `${repository}: ${sec.sectionTitle}`,
              content: sec.content,
              embedding,
              metadata,
            },
          });
        }
        syncedSections++;
      }
    }

    if (policy) {
      await prisma.aiPrReviewPolicy
        .update({
          where: { id: policy.id },
          data: { lastKbSyncedAt: new Date() },
        })
        .catch(() => {});
    }

    return { syncedSections, filesIndexed, commitSha: ref };
  }

  /**
   * Retrieves the highest-relevance Business Plan, Solution Plan, RFC, Decision, and Repo Docs
   * for a given PR review using hybrid vector similarity + keyword overlap + repo scoping + pinned boost.
   */
  public static async retrieveForPrReview(
    orgId: string,
    params: {
      repository: string;
      prTitle: string;
      prDescription: string;
      changedFiles: string[];
      jiraSummaries: string[];
      limit?: number;
    }
  ): Promise<SolutionKnowledgeMatch[]> {
    const queryText = [
      params.repository,
      params.prTitle,
      params.prDescription.slice(0, 1200),
      params.changedFiles.slice(0, 20).join(' '),
      params.jiraSummaries.join(' '),
    ]
      .filter(Boolean)
      .join('\n');

    const queryEmbedding = VectorMemoryService.generateEmbedding(queryText);

    const memories = await prisma.semanticMemory.findMany({
      where: {
        ...visibleMemoryWhere(orgId),
        entityType: { in: ENGINEERING_KB_TYPES },
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });

    const scored: SolutionKnowledgeMatch[] = [];
    for (const mem of memories) {
      const meta = (mem.metadata as any) || {};
      const docRepo = String(meta.repository || '*');
      if (docRepo !== '*' && docRepo.toLowerCase() !== params.repository.toLowerCase()) {
        continue;
      }

      const vecSim = VectorMemoryService.cosineSimilarity(queryEmbedding, mem.embedding);
      const hybridScore = scoreKnowledgeRelevancePure({
        vectorSimilarity: vecSim,
        queryText,
        docTitle: mem.title,
        docContent: mem.content,
        docRepository: docRepo,
        targetRepository: params.repository,
        entityType: mem.entityType,
        pinned: Boolean(meta.pinned),
      });

      if (hybridScore < 0.14 && !meta.pinned && mem.entityType !== 'SOLUTION_PLAN' && mem.entityType !== 'BUSINESS_PLAN') {
        continue;
      }

      scored.push({
        id: mem.id,
        entityType: mem.entityType,
        title: mem.title,
        content: redactSecretsPure(mem.content),
        excerpt: mem.content.length > 260 ? `${mem.content.slice(0, 260)}...` : mem.content,
        similarity: hybridScore,
        repository: docRepo,
        sourceRef: meta.filePath || meta.source || null,
        pinned: Boolean(meta.pinned),
      });
    }

    return scored
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, params.limit || 6);
  }
}
