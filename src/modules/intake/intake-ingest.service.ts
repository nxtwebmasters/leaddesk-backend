import { Integration, IntegrationProvider, Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { NormalizedIntakeItem } from './connectors/connector.types';
import { buildConnectorContext } from './connectors/connector.utils';
import { getSourceConnector, getTargetConnector } from './connectors';
import { IntakeAttachmentsService } from './intake-attachments.service';
import { JobQueueService } from '../../common/queue/job-queue.service';

export type IntakeRole = 'SOURCE' | 'TARGET';

// Providers that exist only for intake are active without an explicit roles setting.
const INTAKE_ONLY_PROVIDERS: IntegrationProvider[] = ['CLICKUP', 'GENERIC_REST', 'OPSTOOL'];

export interface IngestResult {
  fetched: number;
  created: number;
  updated: number;
}

/**
 * Per-integration opt-in: Jira (and any future dual-purpose provider) only takes part in intake
 * when "roles" contains the role, so the existing Jira -> Task import is never affected.
 */
export function hasIntakeRole(integration: Pick<Integration, 'provider' | 'config'>, role: IntakeRole): boolean {
  const roles = ((integration.config as any)?.roles as IntakeRole[] | undefined) || null;
  if (roles) return roles.includes(role);
  return INTAKE_ONLY_PROVIDERS.includes(integration.provider);
}

export function canIngest(integration: Pick<Integration, 'provider' | 'config'>): boolean {
  return hasIntakeRole(integration, 'SOURCE') && !!getSourceConnector(integration.provider);
}

export function canConvertTo(integration: Pick<Integration, 'provider' | 'config'>): boolean {
  return hasIntakeRole(integration, 'TARGET') && !!getTargetConnector(integration.provider);
}

function toData(item: NormalizedIntakeItem) {
  return {
    externalKey: item.externalKey ?? null,
    externalUrl: item.externalUrl ?? null,
    title: item.title,
    description: item.description ?? null,
    itemType: item.itemType || 'TASK',
    priority: item.priority || 'MEDIUM',
    rawStatus: item.rawStatus ?? null,
    reporterName: item.reporterName ?? null,
    reporterEmail: item.reporterEmail ?? null,
    labels: item.labels || [],
    attachments: (item.attachments || []) as unknown as Prisma.InputJsonValue,
    raw: (item.raw ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    sourceCreatedAt: item.sourceCreatedAt ?? null,
    sourceUpdatedAt: item.sourceUpdatedAt ?? null,
    lastSyncedAt: new Date(),
  };
}

export class IntakeIngestService {
  /** Upsert normalized items. Triage status is never reset on update, so converted/ignored items stay that way. */
  public static async upsertItems(integration: Integration, items: NormalizedIntakeItem[]): Promise<IngestResult> {
    let created = 0;
    let updated = 0;
    for (const item of items) {
      if (!item.externalId || !item.title) continue;
      const existing = await prisma.intakeItem.findUnique({
        where: { integrationId_externalId: { integrationId: integration.id, externalId: item.externalId } },
        select: { id: true },
      });
      const data = toData(item);
      if (existing) {
        await prisma.intakeItem.update({ where: { id: existing.id }, data });
        updated++;
        if (item.attachments?.length) {
          await IntakeAttachmentsService.cacheItemAttachments(integration, existing.id, item.attachments);
        }
      } else {
        const createdItem = await prisma.intakeItem.create({
          data: { ...data, externalId: item.externalId, orgId: integration.orgId, integrationId: integration.id },
          select: { id: true },
        });
        created++;
        if (item.attachments?.length) {
          await IntakeAttachmentsService.cacheItemAttachments(integration, createdItem.id, item.attachments);
        }
        await JobQueueService.enqueue({
          orgId: integration.orgId,
          type: 'INTAKE_TRIAGE',
          payload: { orgId: integration.orgId, itemId: createdItem.id },
          idempotencyKey: `intake_triage:${createdItem.id}`,
        }).catch(() => {});
      }
    }
    return { fetched: items.length, created, updated };
  }

  /** Pull changed items from the source tool. `full` ignores the incremental cursor. */
  public static async pullIntegration(integration: Integration, full = false): Promise<IngestResult> {
    const connector = getSourceConnector(integration.provider);
    if (!connector) throw new Error(`${integration.provider} cannot be used as an intake source.`);

    let since: Date | null = null;
    if (!full) {
      const latest = await prisma.intakeItem.aggregate({
        where: { integrationId: integration.id },
        _max: { sourceUpdatedAt: true },
      });
      const max = latest._max.sourceUpdatedAt;
      since = max ? new Date(max.getTime() - 60_000) : null; // 1 min overlap against clock skew
    }
    const items = await connector.pull(buildConnectorContext(integration), since);
    // Oldest change first: if saving stops halfway, the next sync continues from there
    items.sort((a, b) => (a.sourceUpdatedAt?.getTime() || 0) - (b.sourceUpdatedAt?.getTime() || 0));
    return this.upsertItems(integration, items);
  }

  /** Handle an inbound webhook payload for a source integration. */
  public static async handleWebhook(integration: Integration, payload: any): Promise<IngestResult & { handled: boolean; message: string }> {
    const connector = getSourceConnector(integration.provider);
    if (!connector || !canIngest(integration)) {
      return { handled: false, message: 'Integration is not enabled as an intake source', fetched: 0, created: 0, updated: 0 };
    }
    const items = await connector.parseWebhook(buildConnectorContext(integration), payload);
    const result = await this.upsertItems(integration, items);
    return {
      ...result,
      handled: items.length > 0,
      message: items.length ? `Intake: ${result.created} new, ${result.updated} updated` : 'No intake items in event',
    };
  }
}
