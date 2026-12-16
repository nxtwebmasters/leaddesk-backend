import { Integration } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';
import { getSourceConnector, getTargetConnector } from './connectors';
import { AttachmentFile, AttachmentResult, ConnectorContext, TargetConnector } from './connectors/connector.types';
import { buildConnectorContext } from './connectors/connector.utils';
import { hasIntakeRole } from './intake-ingest.service';
import { IntakeStatusSyncService } from './intake-status-sync.service';

interface RequestMeta {
  userId?: string | null;
  ipAddress?: string;
  userAgent?: string;
}

/** Outcome of one optional step of a guided conversion, so the lead sees exactly what happened. */
export interface StepResult {
  step: 'attachments' | 'comment' | 'relate' | 'remoteLink';
  status: 'done' | 'partial' | 'failed';
  message?: string;
  details?: AttachmentResult[];
}

interface StoredAttachment {
  name: string;
  url: string;
}

type LoadedTarget = { integration: Integration; connector: TargetConnector; ctx: ConnectorContext };

export class IntakeTargetActionsService {
  public static async loadTarget(orgId: string, targetId: string): Promise<LoadedTarget> {
    const integration = await prisma.integration.findFirst({ where: { id: targetId, orgId } });
    if (!integration) throw new Error('Integration not found');
    const connector = getTargetConnector(integration.provider);
    if (!connector || !hasIntakeRole(integration, 'TARGET')) {
      throw new Error('This integration is not enabled as a ticket target.');
    }
    if (!integration.isEnabled) throw new Error('The selected target integration is disabled.');
    return { integration, connector, ctx: buildConnectorContext(integration) };
  }

  private static need<T>(fn: T | undefined, what: string): T {
    if (!fn) throw new Error(`This ticket tool does not support ${what}.`);
    return fn;
  }

  // ---------- Read-only lookups for the wizard ----------

  public static async listFields(orgId: string, targetId: string, params: { projectKey: string; issueType?: string }) {
    const t = await this.loadTarget(orgId, targetId);
    return this.need(t.connector.getCreateFields, 'create screen fields').call(t.connector, t.ctx, params);
  }

  public static async searchUsers(orgId: string, targetId: string, params: { projectKey?: string; query: string }) {
    const t = await this.loadTarget(orgId, targetId);
    return this.need(t.connector.searchUsers, 'user search').call(t.connector, t.ctx, params);
  }

  public static async listLinkTypes(orgId: string, targetId: string) {
    const t = await this.loadTarget(orgId, targetId);
    return this.need(t.connector.listLinkTypes, 'issue links').call(t.connector, t.ctx);
  }

  /** Read-only: finds similar tickets so the lead can decide. Nothing is written anywhere. */
  public static async checkDuplicates(orgId: string, itemId: string, input: { targetIntegrationId: string; projectKey: string }) {
    const item = await prisma.intakeItem.findFirst({
      where: { id: itemId, orgId },
      select: { id: true, title: true, externalKey: true },
    });
    if (!item) throw new Error('Intake item not found');

    const t = await this.loadTarget(orgId, input.targetIntegrationId);
    const find = this.need(t.connector.findDuplicates, 'duplicate detection');
    const candidates = await find.call(t.connector, t.ctx, {
      projectKey: input.projectKey,
      title: item.title,
      sourceKey: item.externalKey,
    });

    // Note when another Nxt Work Suite item already points at the same ticket
    const links = candidates.length
      ? await prisma.intakeLink.findMany({
          where: {
            targetIntegrationId: t.integration.id,
            targetKey: { in: candidates.map((c) => c.key) },
            intakeItem: { orgId },
          },
          select: { targetKey: true, intakeItem: { select: { id: true, title: true, externalKey: true } } },
        })
      : [];
    return candidates.map((c) => {
      const linked = links.find((l) => l.targetKey === c.key)?.intakeItem;
      return { ...c, linkedItem: linked && linked.id !== item.id ? linked : null };
    });
  }

  // ---------- Optional steps after a ticket exists ----------

  /** Runs the lead-accepted post-create steps. Each is non-fatal and reported on its own. */
  public static async runPostCreateSteps(params: {
    t: LoadedTarget;
    ticketKey: string;
    sourceItem: { integrationId: string; attachments: StoredAttachment[] };
    uploadUrls: string[];
    comment?: string;
    relateTo?: { issueKey: string; linkType: string };
  }): Promise<StepResult[]> {
    const { t, ticketKey } = params;
    const steps: StepResult[] = [];

    if (params.uploadUrls.length) {
      steps.push(await this.uploadStep(t, ticketKey, params.sourceItem, params.uploadUrls));
    }
    if (params.relateTo) {
      try {
        await this.need(t.connector.linkIssue, 'issue links').call(t.connector, t.ctx, {
          newKey: ticketKey,
          existingKey: params.relateTo.issueKey,
          linkType: params.relateTo.linkType,
        });
        steps.push({ step: 'relate', status: 'done', message: `Linked to ${params.relateTo.issueKey} (${params.relateTo.linkType}).` });
      } catch (err: any) {
        steps.push({ step: 'relate', status: 'failed', message: err?.message || 'Could not link the issues.' });
      }
    }
    if (params.comment) {
      try {
        await this.need(t.connector.addComment, 'comments').call(t.connector, t.ctx, ticketKey, params.comment);
        steps.push({ step: 'comment', status: 'done' });
      } catch (err: any) {
        steps.push({ step: 'comment', status: 'failed', message: err?.message || 'Could not add the comment.' });
      }
    }
    return steps;
  }

  private static async uploadStep(
    t: LoadedTarget,
    ticketKey: string,
    source: { integrationId: string; attachments: StoredAttachment[] },
    urls: string[]
  ): Promise<StepResult> {
    try {
      const files = await this.resolveAttachmentFiles(source, urls);
      const results = await this.need(t.connector.addAttachments, 'attachment upload').call(t.connector, t.ctx, ticketKey, files);
      const ok = results.filter((r) => r.ok).length;
      return {
        step: 'attachments',
        status: ok === results.length ? 'done' : ok === 0 ? 'failed' : 'partial',
        message: `${ok} of ${results.length} file(s) uploaded.`,
        details: results,
      };
    } catch (err: any) {
      return { step: 'attachments', status: 'failed', message: err?.message || 'Could not upload attachments.' };
    }
  }

  /** Only attachments that belong to the intake item can be uploaded, never arbitrary URLs. */
  private static async resolveAttachmentFiles(
    source: { integrationId: string; attachments: StoredAttachment[] },
    urls: string[]
  ): Promise<AttachmentFile[]> {
    const stored = new Map(source.attachments.map((a) => [a.url, a]));
    const sourceIntegration = await prisma.integration.findUnique({ where: { id: source.integrationId } });
    const sourceConnector = sourceIntegration ? getSourceConnector(sourceIntegration.provider) : null;
    const sourceCtx = sourceIntegration ? buildConnectorContext(sourceIntegration) : null;

    const files: AttachmentFile[] = [];
    for (const url of urls) {
      const att = stored.get(url);
      if (!att) throw new Error('One of the selected attachments does not belong to this item.');
      let headers: Record<string, string> | undefined;
      try {
        headers = sourceConnector?.attachmentHeaders && sourceCtx ? sourceConnector.attachmentHeaders(sourceCtx, url) : undefined;
      } catch {
        headers = undefined;
      }
      files.push({ name: att.name, url: att.url, headers });
    }
    return files;
  }

  // ---------- Link an intake item to a ticket that already exists ----------

  public static async linkExisting(
    orgId: string,
    itemId: string,
    input: {
      targetIntegrationId: string;
      issueKey: string;
      addRemoteLink: boolean;
      comment?: string;
      statusSyncEnabled?: boolean;
      notifySourceEnabled?: boolean;
    },
    meta: RequestMeta
  ) {
    const item = await prisma.intakeItem.findFirst({
      where: { id: itemId, orgId },
      include: { links: true, integration: { select: { id: true, name: true } } },
    });
    if (!item) throw new Error('Intake item not found');

    const t = await this.loadTarget(orgId, input.targetIntegrationId);
    this.need(t.connector.findDuplicates, 'linking to existing tickets');
    const already = item.links.find((l) => l.targetIntegrationId === t.integration.id);
    if (already) throw new Error(`Already linked to ${already.targetKey} in ${t.integration.name}.`);

    const issueKey = input.issueKey.trim().toUpperCase();
    // Verifies the ticket exists and is visible with these credentials
    const status = await t.connector.getItemStatus(t.ctx, issueKey);

    const previousStatus = item.triageStatus;
    if (previousStatus !== 'CONVERTED') {
      const claimed = await prisma.intakeItem.updateMany({
        where: { id: item.id, triageStatus: previousStatus },
        data: { triageStatus: 'CONVERTED' },
      });
      if (claimed.count === 0) throw new Error('This item is already being converted. Refresh and try again.');
    }

    const base = String(t.ctx.config.baseApiUrl || '').replace(/\/$/, '');
    let link;
    try {
      link = await prisma.intakeLink.create({
        data: {
          intakeItemId: item.id,
          targetIntegrationId: t.integration.id,
          targetKey: issueKey,
          targetUrl: base ? `${base}/browse/${issueKey}` : null,
          targetStatus: status,
          targetProjectKey: issueKey.includes('-') ? issueKey.split('-')[0] : null,
          createdById: meta.userId || null,
          ...(input.statusSyncEnabled !== undefined ? { statusSyncEnabled: input.statusSyncEnabled } : {}),
          ...(input.notifySourceEnabled !== undefined ? { notifySourceEnabled: input.notifySourceEnabled } : {}),
        },
      });
    } catch (err) {
      if (previousStatus !== 'CONVERTED') {
        await prisma.intakeItem.update({ where: { id: item.id }, data: { triageStatus: previousStatus } }).catch(() => undefined);
      }
      throw err;
    }

    const steps: StepResult[] = [];
    if (input.addRemoteLink && item.externalUrl && t.connector.addRemoteLink) {
      try {
        await t.connector.addRemoteLink(t.ctx, issueKey, {
          url: item.externalUrl,
          title: `${item.integration.name}${item.externalKey ? ` ${item.externalKey}` : ''}`,
        });
        steps.push({ step: 'remoteLink', status: 'done' });
      } catch (err: any) {
        steps.push({ step: 'remoteLink', status: 'failed', message: err?.message || 'Could not add the link.' });
      }
    }
    if (input.comment && t.connector.addComment) {
      try {
        await t.connector.addComment(t.ctx, issueKey, input.comment);
        steps.push({ step: 'comment', status: 'done' });
      } catch (err: any) {
        steps.push({ step: 'comment', status: 'failed', message: err?.message || 'Could not add the comment.' });
      }
    }

    await this.audit(orgId, meta, 'INTAKE_ITEM_LINKED', item.id, {
      source: item.integration.name,
      sourceKey: item.externalKey,
      target: t.integration.name,
      targetKey: issueKey,
      steps: steps.map((s) => `${s.step}:${s.status}`),
    });
    await IntakeStatusSyncService.notifyConverted(link.id);

    return { link, steps };
  }

  // ---------- Actions on an existing link (Jira panel and step retries) ----------

  private static async loadLinkContext(orgId: string, linkId: string) {
    const link = await prisma.intakeLink.findFirst({
      where: { id: linkId, intakeItem: { orgId } },
      include: {
        intakeItem: { select: { id: true, integrationId: true, attachments: true, externalKey: true } },
      },
    });
    if (!link) throw new Error('Link not found');
    const t = await this.loadTarget(orgId, link.targetIntegrationId);
    return { link, t };
  }

  public static async listLinkComments(orgId: string, linkId: string) {
    const { link, t } = await this.loadLinkContext(orgId, linkId);
    return this.need(t.connector.listComments, 'comments').call(t.connector, t.ctx, link.targetKey);
  }

  public static async addLinkComment(orgId: string, linkId: string, text: string, meta: RequestMeta) {
    const { link, t } = await this.loadLinkContext(orgId, linkId);
    const res = await this.need(t.connector.addComment, 'comments').call(t.connector, t.ctx, link.targetKey, text);
    await this.audit(orgId, meta, 'INTAKE_LINK_COMMENT_ADDED', link.intakeItem.id, { targetKey: link.targetKey });
    return res;
  }

  public static async listLinkTransitions(orgId: string, linkId: string) {
    const { link, t } = await this.loadLinkContext(orgId, linkId);
    return this.need(t.connector.listTransitions, 'status changes').call(t.connector, t.ctx, link.targetKey);
  }

  public static async transitionLink(
    orgId: string,
    linkId: string,
    input: { transitionId: string; fields?: Record<string, unknown>; comment?: string },
    meta: RequestMeta
  ) {
    const { link, t } = await this.loadLinkContext(orgId, linkId);
    const res = await this.need(t.connector.transition, 'status changes').call(t.connector, t.ctx, link.targetKey, input);
    await this.audit(orgId, meta, 'INTAKE_LINK_TRANSITIONED', link.intakeItem.id, {
      targetKey: link.targetKey,
      from: link.targetStatus,
      to: res.status,
    });
    // Records the new status and tells the source tool, unless the lead rejected that notification
    return IntakeStatusSyncService.refreshLink(orgId, link.id);
  }

  public static async uploadLinkAttachments(orgId: string, linkId: string, urls: string[], meta: RequestMeta) {
    const { link, t } = await this.loadLinkContext(orgId, linkId);
    const source = {
      integrationId: link.intakeItem.integrationId,
      attachments: ((link.intakeItem.attachments as unknown as StoredAttachment[] | null) || []) as StoredAttachment[],
    };
    const step = await this.uploadStep(t, link.targetKey, source, urls);
    await this.audit(orgId, meta, 'INTAKE_LINK_ATTACHMENTS_UPLOADED', link.intakeItem.id, {
      targetKey: link.targetKey,
      result: step.message,
    });
    return step;
  }

  public static async setLinkSync(
    orgId: string,
    linkId: string,
    flags: { statusSyncEnabled?: boolean; notifySourceEnabled?: boolean },
    meta: RequestMeta
  ) {
    const link = await prisma.intakeLink.findFirst({
      where: { id: linkId, intakeItem: { orgId } },
      select: { id: true, intakeItemId: true, targetKey: true },
    });
    if (!link) throw new Error('Link not found');
    const updated = await prisma.intakeLink.update({
      where: { id: link.id },
      data: {
        ...(flags.statusSyncEnabled !== undefined ? { statusSyncEnabled: flags.statusSyncEnabled } : {}),
        ...(flags.notifySourceEnabled !== undefined ? { notifySourceEnabled: flags.notifySourceEnabled } : {}),
      },
    });
    await this.audit(orgId, meta, 'INTAKE_LINK_SYNC_CHANGED', link.intakeItemId, { targetKey: link.targetKey, ...flags });
    return updated;
  }

  private static async audit(orgId: string, meta: RequestMeta, action: string, entityId: string, payload: Record<string, unknown>) {
    await AuditService.log({
      orgId,
      userId: meta.userId || undefined,
      action,
      entityType: 'IntakeItem',
      entityId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      payload,
    }).catch(() => undefined);
  }
}
