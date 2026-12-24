import crypto from 'crypto';
import { Integration } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { getTargetConnector } from './connectors';
import { assertSafeUrl, buildConnectorContext, connectorFetch, revealSecretSafe } from './connectors/connector.utils';
import { canConvertTo } from './intake-ingest.service';

type LinkWithRefs = {
  id: string;
  targetKey: string;
  targetUrl: string | null;
  targetStatus: string | null;
  targetProjectKey: string | null;
  sprintName: string | null;
  notifySourceEnabled: boolean;
  intakeItem: { externalId: string; externalKey: string | null; integration: Integration };
};

const REFRESH_BATCH = 25;

export class IntakeStatusSyncService {
  /**
   * Optional standard callback to the source tool so it can show "converted to PROJ-123 / status".
   * Sent only when the source integration defines connector.statusCallback.url. Best effort.
   */
  public static async notifySource(link: LinkWithRefs, event: 'converted' | 'status_changed'): Promise<void> {
    // The lead can reject telling the source tool about this ticket
    if (!link.notifySourceEnabled) return;
    const source = link.intakeItem.integration;
    const callback = (source.config as any)?.connector?.statusCallback as
      | { url?: string; headers?: Record<string, string> }
      | undefined;
    if (!callback?.url) return;

    try {
      const url = await assertSafeUrl(callback.url);
      const body = JSON.stringify({
        event,
        item: { id: link.intakeItem.externalId, key: link.intakeItem.externalKey },
        ticket: {
          key: link.targetKey,
          url: link.targetUrl,
          status: link.targetStatus,
          project: link.targetProjectKey,
          sprint: link.sprintName,
        },
        sentAt: new Date().toISOString(),
      });
      const secret = revealSecretSafe(source.webhookSecret);
      const signature: Record<string, string> = secret
        ? { 'X-LeadDesk-Signature': crypto.createHmac('sha256', secret).update(body).digest('hex') }
        : {};
      const res = await connectorFetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(callback.headers || {}), ...signature },
        body,
        redirect: 'manual',
      });
      if (!res.ok) console.warn(`[intake.statusCallback] ${source.name} returned HTTP ${res.status}`);
    } catch (err: any) {
      console.warn(`[intake.statusCallback] ${source.name} failed: ${err.message}`);
    }
  }

  private static async loadLink(linkId: string): Promise<LinkWithRefs | null> {
    return prisma.intakeLink.findUnique({
      where: { id: linkId },
      select: {
        id: true,
        targetKey: true,
        targetUrl: true,
        targetStatus: true,
        targetProjectKey: true,
        sprintName: true,
        notifySourceEnabled: true,
        intakeItem: { select: { externalId: true, externalKey: true, integration: true } },
      },
    });
  }

  private static async applyStatus(linkId: string, status: string | null): Promise<boolean> {
    const current = await prisma.intakeLink.findUnique({ where: { id: linkId }, select: { targetStatus: true } });
    if (!current) return false;
    const changed = !!status && status !== current.targetStatus;
    await prisma.intakeLink.update({
      where: { id: linkId },
      data: { lastSyncedAt: new Date(), ...(changed ? { targetStatus: status } : {}) },
    });
    if (changed) {
      const link = await this.loadLink(linkId);
      if (link) await this.notifySource(link, 'status_changed');
    }
    return changed;
  }

  /** Manual refresh of one link, used by the Intake page. */
  public static async refreshLink(orgId: string, linkId: string) {
    const link = await prisma.intakeLink.findFirst({
      where: { id: linkId, intakeItem: { orgId } },
      include: { targetIntegration: true },
    });
    if (!link) throw new Error('Link not found');
    const connector = getTargetConnector(link.targetIntegration.provider);
    if (!connector) throw new Error('Target integration cannot report status');
    const status = await connector.getItemStatus(buildConnectorContext(link.targetIntegration), link.targetKey);
    await this.applyStatus(link.id, status);
    return prisma.intakeLink.findUniqueOrThrow({ where: { id: link.id } });
  }

  /** Webhook path: a target tool (e.g. Jira) reports that one of its issues changed. */
  public static async handleTargetWebhook(integration: Integration, payload: any): Promise<number> {
    if (!canConvertTo(integration)) return 0;
    const key =
      payload?.issue?.key ||
      payload?.issue?.identifier ||
      (payload?.issue?.number ? `#${payload.issue.number}` : null) ||
      payload?.data?.identifier ||
      payload?.data?.id ||
      payload?.task_id ||
      payload?.task?.id ||
      null;
    const status =
      payload?.issue?.fields?.status?.name ||
      payload?.issue?.state?.name ||
      payload?.issue?.state ||
      payload?.data?.state?.name ||
      payload?.status?.status ||
      payload?.task?.status?.status ||
      null;
    if (!key || !status) return 0;
    const links = await prisma.intakeLink.findMany({
      where: { targetIntegrationId: integration.id, targetKey: String(key), statusSyncEnabled: true },
      select: { id: true },
    });
    let changed = 0;
    for (const l of links) if (await this.applyStatus(l.id, String(status))) changed++;
    return changed;
  }

  /** Scheduled path: refresh the least recently synced links of a target integration. */
  public static async refreshOpenLinks(integration: Integration): Promise<number> {
    const connector = getTargetConnector(integration.provider);
    if (!connector || !canConvertTo(integration)) return 0;
    const ctx = buildConnectorContext(integration);
    const links = await prisma.intakeLink.findMany({
      where: { targetIntegrationId: integration.id, statusSyncEnabled: true },
      orderBy: { lastSyncedAt: 'asc' },
      take: REFRESH_BATCH,
      select: { id: true, targetKey: true },
    });
    let changed = 0;
    for (const l of links) {
      try {
        const status = await connector.getItemStatus(ctx, l.targetKey);
        if (await this.applyStatus(l.id, status)) changed++;
      } catch (err: any) {
        console.warn(`[intake.statusSync] ${integration.name} ${l.targetKey}: ${err.message}`);
      }
    }
    return changed;
  }

  /** Used right after conversion. */
  public static async notifyConverted(linkId: string): Promise<void> {
    const link = await this.loadLink(linkId);
    if (link) await this.notifySource(link, 'converted');
  }
}
