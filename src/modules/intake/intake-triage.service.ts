// ai_generated_code: AI auto-triage for newly ingested intake items with duplicate detection and effort estimates
import { prisma } from '../../common/prisma';
import { AiProviderService } from '../../common/ai/ai-provider.service';
import { VectorMemoryService } from '../ai-decision/vector-memory.service';

export class IntakeTriageService {
  public static async triageItem(orgId: string, itemId: string) {
    const item = await prisma.intakeItem.findFirst({ where: { id: itemId, orgId } });
    if (!item) throw new Error('Intake item not found');

    const [existingItems, tasks, jiraItems, vectorHits] = await Promise.all([
      prisma.intakeItem.findMany({
        where: { orgId, id: { not: item.id } },
        select: { id: true, title: true, description: true, externalKey: true },
        orderBy: { createdAt: 'desc' },
        take: 80,
      }),
      prisma.task.findMany({
        where: { orgId, type: { not: 'PERSONAL' }, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
        select: { id: true, title: true, description: true, externalKey: true },
        orderBy: { createdAt: 'desc' },
        take: 80,
      }),
      // ai_generated_code: Include linked Jira intake issues in duplicate candidate scoring
      prisma.intakeItem.findMany({
        where: { orgId, id: { not: item.id }, integration: { provider: 'JIRA' } },
        select: { id: true, title: true, description: true, externalKey: true },
        orderBy: { createdAt: 'desc' },
        take: 80,
      }),
      VectorMemoryService.search(orgId, `${item.title} ${item.description || ''}`, 8, 0.2).catch(() => []),
    ]);

    const query = `${item.title} ${item.description || ''}`.toLowerCase();
    const duplicates = [
      ...existingItems.map((row) => ({ type: 'INTAKE', id: row.id, title: row.title, score: this.overlap(query, `${row.title} ${row.description || ''} ${row.externalKey || ''}`) })),
      ...tasks.map((row) => ({ type: row.externalKey ? 'JIRA' : 'TASK', id: row.id, title: row.externalKey ? `${row.externalKey} ${row.title}` : row.title, score: this.overlap(query, `${row.title} ${row.description || ''} ${row.externalKey || ''}`) })),
      ...jiraItems.map((row) => ({ type: 'JIRA', id: row.id, title: row.externalKey ? `${row.externalKey} ${row.title}` : row.title, score: this.overlap(query, `${row.title} ${row.description || ''} ${row.externalKey || ''}`) })),
      ...vectorHits.map((hit) => ({ type: 'VECTOR', id: hit.entityId || hit.id, title: hit.title, score: hit.similarity })),
    ]
      .filter((row) => row.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const members = await prisma.orgMembership.findMany({
      where: { orgId, isActive: true },
      include: { user: { select: { id: true, displayName: true } } },
      take: 20,
    });
    const recommendedOwner = members[0]?.user || null;

    let ai: any = null;
    try {
      const prompt = `Triage this intake item. Return JSON with keys priority (LOW|MEDIUM|HIGH|URGENT), category, effort (XS|S|M|L|XL), acceptanceCriteria (string array).\nTitle: ${item.title}\nDescription: ${item.description || ''}`;
      const raw = await AiProviderService.generateText(prompt, { orgId, module: 'INTAKE_TRIAGE' } as any);
      if (raw?.text) {
        const match = String(raw.text).match(/\{[\s\S]*\}/);
        if (match) ai = JSON.parse(match[0]);
      }
    } catch {
      ai = null;
    }

    const triage = {
      priority: ai?.priority || item.priority,
      category: ai?.category || item.itemType,
      effort: ai?.effort || this.estimateEffort(item.description || item.title),
      acceptanceCriteria: ai?.acceptanceCriteria || [`Deliver ${item.title} with verified outcome`],
      recommendedOwnerId: recommendedOwner?.id || null,
      recommendedOwnerName: recommendedOwner?.displayName || null,
    };

    await prisma.intakeItem.update({
      where: { id: item.id },
      data: {
        aiTriageData: triage,
        aiTriagedAt: new Date(),
        duplicateCandidates: duplicates,
        priority: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(triage.priority) ? triage.priority : item.priority,
      },
    });

    await VectorMemoryService.indexDocument(orgId, {
      entityType: 'NOTE',
      entityId: item.id,
      title: `Intake: ${item.title}`,
      content: item.description || item.title,
      visibility: 'ORG',
    } as any).catch(() => {});

    return { triage, duplicates };
  }

  private static overlap(a: string, b: string): number {
    const left = new Set(a.toLowerCase().split(/\W+/).filter((t) => t.length > 2));
    const right = new Set(b.toLowerCase().split(/\W+/).filter((t) => t.length > 2));
    if (!left.size || !right.size) return 0;
    let hit = 0;
    for (const token of left) if (right.has(token)) hit++;
    return hit / Math.max(left.size, right.size);
  }

  private static estimateEffort(text: string): string {
    const len = text.length;
    if (len < 80) return 'XS';
    if (len < 200) return 'S';
    if (len < 500) return 'M';
    if (len < 1200) return 'L';
    return 'XL';
  }
}
