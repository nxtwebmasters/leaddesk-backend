import { Integration, IntakeTriageStatus, Prisma } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { AuditService } from '../compliance/audit.service';
import { getTargetConnector } from './connectors';
import { ConversionSettings, targetCapabilities } from './connectors/connector.types';
import { IntakeTargetActionsService } from './intake-target-actions.service';
import { buildConnectorContext } from './connectors/connector.utils';
import { IntakeIngestService, canConvertTo, canIngest, hasIntakeRole } from './intake-ingest.service';
import { IntakeStatusSyncService } from './intake-status-sync.service';
import { ConversionSettingsInput } from './intake.types';

const ITEM_SELECT = {
  id: true,
  externalId: true,
  externalKey: true,
  externalUrl: true,
  title: true,
  description: true,
  itemType: true,
  priority: true,
  rawStatus: true,
  reporterName: true,
  reporterEmail: true,
  labels: true,
  attachments: true,
  triageStatus: true,
  sourceCreatedAt: true,
  sourceUpdatedAt: true,
  lastSyncedAt: true,
  createdAt: true,
  integration: { select: { id: true, name: true, provider: true } },
  links: {
    select: {
      id: true,
      targetKey: true,
      targetUrl: true,
      targetStatus: true,
      targetProjectKey: true,
      sprintName: true,
      statusSyncEnabled: true,
      notifySourceEnabled: true,
      createdAt: true,
      targetIntegration: { select: { id: true, name: true, provider: true } },
    },
  },
} satisfies Prisma.IntakeItemSelect;

interface RequestMeta {
  userId?: string | null;
  ipAddress?: string;
  userAgent?: string;
}

export class IntakeService {
  private static async loadIntegration(orgId: string, id: string): Promise<Integration> {
    const integration = await prisma.integration.findFirst({ where: { id, orgId } });
    if (!integration) throw new Error('Integration not found');
    return integration;
  }

  /** Integrations that can act as a source and/or target, for the Intake page selectors. */
  public static async listConnections(orgId: string) {
    const integrations = await prisma.integration.findMany({
      where: { orgId },
      select: { id: true, name: true, provider: true, isEnabled: true, config: true, lastSyncAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const withRoles = integrations.map((i) => ({
      id: i.id,
      name: i.name,
      provider: i.provider,
      isEnabled: i.isEnabled,
      lastSyncAt: i.lastSyncAt,
      isSource: canIngest(i),
      isTarget: canConvertTo(i),
      // Which guided steps this target supports (Jira: all of them)
      capabilities: canConvertTo(i) ? targetCapabilities(getTargetConnector(i.provider)!) : null,
      // Whether the source tool can be told about converted tickets
      hasStatusCallback: !!(i.config as any)?.connector?.statusCallback?.url,
    }));
    return withRoles.filter((i) => i.isSource || i.isTarget);
  }

  public static async listItems(
    orgId: string,
    q: { status?: IntakeTriageStatus; sourceId?: string; type?: string; priority?: any; search?: string; limit: number; offset: number }
  ) {
    const where: Prisma.IntakeItemWhereInput = { orgId };
    if (q.sourceId) where.integrationId = q.sourceId;
    if (q.type) where.itemType = q.type.toUpperCase();
    if (q.priority) where.priority = q.priority;
    if (q.search) {
      where.OR = [
        { title: { contains: q.search, mode: 'insensitive' } },
        { externalKey: { contains: q.search, mode: 'insensitive' } },
        { reporterName: { contains: q.search, mode: 'insensitive' } },
      ];
    }
    const listWhere: Prisma.IntakeItemWhereInput = q.status ? { ...where, triageStatus: q.status } : where;

    const [items, total, grouped] = await Promise.all([
      prisma.intakeItem.findMany({
        where: listWhere,
        select: ITEM_SELECT,
        orderBy: [{ sourceUpdatedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        take: q.limit,
        skip: q.offset,
      }),
      prisma.intakeItem.count({ where: listWhere }),
      prisma.intakeItem.groupBy({ by: ['triageStatus'], where, _count: { _all: true } }),
    ]);

    const counts: Record<string, number> = { NEW: 0, TRIAGED: 0, CONVERTED: 0, IGNORED: 0 };
    for (const g of grouped) counts[g.triageStatus] = g._count._all;
    return { items, total, counts };
  }

  public static async getItem(orgId: string, id: string) {
    const item = await prisma.intakeItem.findFirst({ where: { id, orgId }, select: { ...ITEM_SELECT, raw: true } });
    if (!item) throw new Error('Intake item not found');
    return item;
  }

  public static async setTriageStatus(orgId: string, id: string, status: 'IGNORED' | 'NEW' | 'TRIAGED', meta: RequestMeta) {
    const item = await prisma.intakeItem.findFirst({ where: { id, orgId }, select: { id: true, triageStatus: true } });
    if (!item) throw new Error('Intake item not found');
    if (item.triageStatus === 'CONVERTED') throw new Error('This item is already converted to a ticket.');
    await prisma.intakeItem.update({ where: { id }, data: { triageStatus: status } });
    await AuditService.log({
      orgId,
      userId: meta.userId || undefined,
      action: `INTAKE_ITEM_${status}`,
      entityType: 'IntakeItem',
      entityId: id,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      payload: { from: item.triageStatus, to: status },
    });
    return this.getItem(orgId, id);
  }

  public static async syncSource(orgId: string, sourceId: string, full: boolean) {
    const integration = await this.loadIntegration(orgId, sourceId);
    if (!canIngest(integration)) throw new Error('This integration is not enabled as an intake source.');
    const result = await IntakeIngestService.pullIntegration(integration, full);
    await prisma.integration.update({ where: { id: integration.id }, data: { lastSyncAt: new Date() } });
    return result;
  }

  public static async listTargetOptions(
    orgId: string,
    targetId: string,
    kind: 'projects' | 'issueTypes' | 'boards' | 'sprints',
    params: { projectKey?: string; boardId?: string }
  ) {
    const integration = await this.loadIntegration(orgId, targetId);
    const connector = getTargetConnector(integration.provider);
    if (!connector || !hasIntakeRole(integration, 'TARGET')) throw new Error('This integration is not enabled as a ticket target.');
    return connector.listOptions(buildConnectorContext(integration), kind, params);
  }

  // ---------- Conversion profiles ----------

  public static async listProfiles(orgId: string, targetIntegrationId?: string) {
    return prisma.conversionProfile.findMany({
      where: { orgId, ...(targetIntegrationId ? { targetIntegrationId } : {}) },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
  }

  public static async createProfile(
    orgId: string,
    input: { targetIntegrationId: string; name: string; isDefault: boolean; settings: ConversionSettingsInput }
  ) {
    const target = await this.loadIntegration(orgId, input.targetIntegrationId);
    return prisma.$transaction(async (tx) => {
      if (input.isDefault) {
        await tx.conversionProfile.updateMany({
          where: { orgId, targetIntegrationId: target.id, isDefault: true },
          data: { isDefault: false },
        });
      }
      return tx.conversionProfile.create({
        data: {
          orgId,
          targetIntegrationId: target.id,
          name: input.name,
          isDefault: input.isDefault,
          settings: input.settings as Prisma.InputJsonValue,
        },
      });
    });
  }

  public static async updateProfile(
    orgId: string,
    id: string,
    input: { name?: string; isDefault?: boolean; settings?: ConversionSettingsInput }
  ) {
    const existing = await prisma.conversionProfile.findFirst({ where: { id, orgId } });
    if (!existing) throw new Error('Profile not found');
    return prisma.$transaction(async (tx) => {
      if (input.isDefault) {
        await tx.conversionProfile.updateMany({
          where: { orgId, targetIntegrationId: existing.targetIntegrationId, isDefault: true, NOT: { id } },
          data: { isDefault: false },
        });
      }
      return tx.conversionProfile.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          ...(input.settings !== undefined ? { settings: input.settings as Prisma.InputJsonValue } : {}),
        },
      });
    });
  }

  public static async deleteProfile(orgId: string, id: string) {
    const existing = await prisma.conversionProfile.findFirst({ where: { id, orgId } });
    if (!existing) throw new Error('Profile not found');
    await prisma.conversionProfile.delete({ where: { id } });
  }

  // ---------- Convert ----------

  /**
   * One-click conversion: creates the ticket in the target tool (with a back-link to the source item),
   * optionally places it in a sprint, records the link and marks the item CONVERTED.
   */
  public static async convertItem(
    orgId: string,
    itemId: string,
    input: {
      targetIntegrationId: string;
      profileId?: string;
      settings?: ConversionSettingsInput;
      saveAsProfile?: { name: string; isDefault: boolean };
      attachments?: Array<{ url: string; mode: 'UPLOAD' | 'LINK' | 'SKIP' }>;
      comment?: string;
      relateTo?: { issueKey: string; linkType: string };
      statusSyncEnabled?: boolean;
      notifySourceEnabled?: boolean;
    },
    meta: RequestMeta
  ) {
    const item = await prisma.intakeItem.findFirst({
      where: { id: itemId, orgId },
      include: { integration: { select: { id: true, name: true } }, links: true },
    });
    if (!item) throw new Error('Intake item not found');

    const target = await this.loadIntegration(orgId, input.targetIntegrationId);
    const connector = getTargetConnector(target.provider);
    if (!connector || !canConvertTo(target)) throw new Error('The selected integration is not enabled as a ticket target.');
    if (!target.isEnabled) throw new Error('The selected target integration is disabled.');

    const already = item.links.find((l) => l.targetIntegrationId === target.id);
    if (already) throw new Error(`Already converted to ${already.targetKey} in ${target.name}.`);

    let profileSettings: ConversionSettings = {};
    if (input.profileId) {
      const profile = await prisma.conversionProfile.findFirst({
        where: { id: input.profileId, orgId, targetIntegrationId: target.id },
      });
      if (!profile) throw new Error('Conversion profile not found for this target.');
      profileSettings = (profile.settings as ConversionSettings) || {};
    }
    const settings: ConversionSettings = { ...profileSettings, ...(input.settings || {}) };

    // Attachment choices: by default every attachment is listed as a link (the original behavior);
    // the wizard can mark files to upload to the ticket instead, or leave them out
    const itemAttachments = ((item.attachments as Array<{ name: string; url: string }> | null) || []);
    const modeByUrl = new Map((input.attachments || []).map((a) => [a.url, a.mode]));
    const linkedAttachments = itemAttachments.filter((a) => (modeByUrl.get(a.url) ?? 'LINK') === 'LINK');
    const uploadUrls = itemAttachments.filter((a) => modeByUrl.get(a.url) === 'UPLOAD').map((a) => a.url);
    if (uploadUrls.length && !connector.addAttachments) {
      throw new Error('This ticket tool cannot receive uploaded attachments. Choose "link only" instead.');
    }

    // Claim the item so a double click cannot create two tickets
    const previousStatus = item.triageStatus;
    if (previousStatus !== 'CONVERTED') {
      const claimed = await prisma.intakeItem.updateMany({
        where: { id: item.id, triageStatus: previousStatus },
        data: { triageStatus: 'CONVERTED' },
      });
      if (claimed.count === 0) throw new Error('This item is already being converted. Refresh and try again.');
    }

    let created;
    try {
      created = await connector.createItem(buildConnectorContext(target), {
        item: {
          externalId: item.externalId,
          externalKey: item.externalKey,
          externalUrl: item.externalUrl,
          title: item.title,
          description: item.description,
          itemType: item.itemType,
          priority: item.priority,
          rawStatus: item.rawStatus,
          reporterName: item.reporterName,
          reporterEmail: item.reporterEmail,
          labels: item.labels,
          attachments: linkedAttachments,
          sourceName: item.integration.name,
        },
        settings,
        sourceLink: item.externalUrl,
      });
    } catch (err) {
      if (previousStatus !== 'CONVERTED') {
        await prisma.intakeItem.update({ where: { id: item.id }, data: { triageStatus: previousStatus } }).catch(() => undefined);
      }
      throw err;
    }

    const ticket = created;
    const saveLink = () =>
      prisma.intakeLink.create({
        data: {
          intakeItemId: item.id,
          targetIntegrationId: target.id,
          targetKey: ticket.key,
          targetUrl: ticket.url,
          targetStatus: ticket.status ?? null,
          targetProjectKey: ticket.projectKey ?? settings.projectKey ?? null,
          sprintId: ticket.sprintId ?? null,
          sprintName: ticket.sprintName ?? null,
          createdById: meta.userId || null,
          ...(input.statusSyncEnabled !== undefined ? { statusSyncEnabled: input.statusSyncEnabled } : {}),
          ...(input.notifySourceEnabled !== undefined ? { notifySourceEnabled: input.notifySourceEnabled } : {}),
        },
      });
    let link;
    try {
      // The ticket exists now, so a short database problem gets a second try
      link = await saveLink().catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return saveLink();
      });
    } catch (err: any) {
      await AuditService.log({
        orgId,
        userId: meta.userId || undefined,
        action: 'INTAKE_LINK_FAILED',
        entityType: 'IntakeItem',
        entityId: item.id,
        payload: { target: target.name, targetKey: ticket.key, targetUrl: ticket.url },
      }).catch(() => undefined);
      throw new Error(
        `Ticket ${ticket.key} was created in ${target.name} (${ticket.url}) but could not be linked. Do not convert this item again: ${err.message}`
      );
    }

    if (input.saveAsProfile) {
      await this.createProfile(orgId, {
        targetIntegrationId: target.id,
        name: input.saveAsProfile.name,
        isDefault: input.saveAsProfile.isDefault,
        settings: settings as ConversionSettingsInput,
      }).catch((err) => created.warnings.push(`Ticket created, but the profile was not saved: ${err.message}`));
    }

    // Steps the lead accepted in the wizard; each reports on its own and never undoes the ticket
    const steps =
      uploadUrls.length || input.comment || input.relateTo
        ? await IntakeTargetActionsService.runPostCreateSteps({
            t: { integration: target, connector, ctx: buildConnectorContext(target) },
            ticketKey: created.key,
            sourceItem: { integrationId: item.integrationId, attachments: itemAttachments },
            uploadUrls,
            comment: input.comment,
            relateTo: input.relateTo,
          })
        : [];

    await AuditService.log({
      orgId,
      userId: meta.userId || undefined,
      action: 'INTAKE_ITEM_CONVERTED',
      entityType: 'IntakeItem',
      entityId: item.id,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      payload: {
        source: item.integration.name,
        sourceKey: item.externalKey,
        target: target.name,
        targetKey: created.key,
        projectKey: link.targetProjectKey,
        sprint: created.sprintName,
        steps: steps.map((s) => `${s.step}:${s.status}`),
        fieldsSet: Object.keys(settings.fields || {}),
      },
    }).catch(() => undefined);

    await IntakeStatusSyncService.notifyConverted(link.id);

    return { link, item: await this.getItem(orgId, item.id), warnings: created.warnings, steps };
  }
}
