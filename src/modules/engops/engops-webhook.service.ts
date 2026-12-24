// ai_generated_code: Ingest CI/CD deployment and incident-manager webhooks into DORA telemetry
import { prisma } from '../../common/prisma';
import { DoraService } from './dora.service';
import { parseDeployment } from './deployment-events';

export class EngOpsWebhookService {
  // Returns { ignored: true } for events that are not a finished deployment
  public static async ingestDeployment(orgId: string, provider: string, payload: any) {
    const parsed = parseDeployment(provider, payload || {});
    if (!parsed) return { ignored: true, reason: 'Not a finished deployment event' };

    if (parsed.externalId) {
      const repeated = await prisma.deployment.findFirst({
        where: { orgId, metadata: { path: ['externalId'], equals: parsed.externalId } },
      });
      if (repeated) return repeated;
    }

    // Lead time is known only when the deployment names its pull request
    let pullRequestWatchId: string | null = null;
    let leadTimeMinutes: number | null = null;
    if (parsed.repository && parsed.prNumber) {
      const pr = await prisma.pullRequestWatch.findFirst({
        where: { orgId, repository: { equals: parsed.repository, mode: 'insensitive' }, prNumber: parsed.prNumber },
      });
      if (pr) {
        pullRequestWatchId = pr.id;
        leadTimeMinutes = Math.max(0, Math.round((Date.now() - pr.openedAt.getTime()) / 60000));
      }
    }

    const deployment = await DoraService.recordDeployment(orgId, {
      serviceName: parsed.serviceName,
      version: parsed.version,
      environment: parsed.environment,
      status: parsed.status,
      commitSha: parsed.commitSha,
      commitMessage: parsed.commitMessage,
      leadTimeMinutes,
      deployedBy: parsed.deployedBy,
      workspaceId: null,
    });
    return prisma.deployment.update({
      where: { id: deployment.id },
      data: { pullRequestWatchId, metadata: parsed.externalId ? { externalId: parsed.externalId } : undefined },
    });
  }

  public static async ingestIncident(orgId: string, provider: string, payload: any) {
    const parsed = this.parseIncident(provider, payload);
    if (parsed.externalId) {
      const existing = await prisma.incident.findFirst({
        where: {
          orgId,
          title: parsed.title,
          serviceName: parsed.serviceName,
          OR: [{ status: { not: 'RESOLVED' } }, { startedAt: parsed.startedAt }],
        },
        orderBy: { startedAt: 'desc' },
      });
      // Later events about the same incident update it instead of adding another one
      if (existing && (existing.status === 'RESOLVED' || parsed.status !== 'RESOLVED')) return existing;
      if (existing) {
        const resolvedAt = parsed.resolvedAt || new Date();
        const recoveryTimeMinutes = Math.max(
          0,
          Math.round((resolvedAt.getTime() - existing.startedAt.getTime()) / 60000)
        );
        return prisma.incident.update({
          where: { id: existing.id },
          data: { status: 'RESOLVED', resolvedAt, recoveryTimeMinutes },
        });
      }
    }

    return DoraService.recordIncident(orgId, {
      title: parsed.title,
      description: parsed.description,
      severity: parsed.severity as 'SEV1_CRITICAL' | 'SEV2_HIGH' | 'SEV3_MEDIUM' | 'SEV4_LOW',
      status: parsed.status as 'INVESTIGATING' | 'IDENTIFIED' | 'MITIGATED' | 'RESOLVED',
      serviceName: parsed.serviceName,
      startedAt: parsed.startedAt.toISOString(),
      resolvedAt: parsed.resolvedAt ? parsed.resolvedAt.toISOString() : null,
      isChangeFailure: parsed.isChangeFailure,
    });
  }

  private static parseIncident(provider: string, payload: any) {
    const p = String(provider || '').toUpperCase();
    if (p === 'PAGERDUTY') {
      const incident = payload.event?.data || payload.incident || payload;
      const resolved = String(payload.event?.event_type || incident.status || '').toLowerCase().includes('resolve');
      return {
        externalId: incident.id,
        title: incident.title || incident.summary || 'PagerDuty incident',
        description: incident.description || null,
        severity: incident.urgency === 'high' ? 'SEV1_CRITICAL' : 'SEV2_HIGH',
        status: (resolved ? 'RESOLVED' : 'INVESTIGATING') as 'RESOLVED' | 'INVESTIGATING',
        serviceName: incident.service?.summary || incident.service?.name || 'pagerduty',
        startedAt: incident.created_at ? new Date(incident.created_at) : new Date(),
        resolvedAt: resolved ? new Date() : null,
        isChangeFailure: true,
      };
    }
    if (p === 'OPSGENIE') {
      const alert = payload.alert || payload;
      const resolved = String(payload.action || alert.status || '').toLowerCase().includes('close');
      return {
        externalId: alert.alertId || alert.id,
        title: alert.message || 'Opsgenie alert',
        description: alert.description || null,
        severity: String(alert.priority || '').startsWith('P1') ? 'SEV1_CRITICAL' : 'SEV2_HIGH',
        status: (resolved ? 'RESOLVED' : 'INVESTIGATING') as 'RESOLVED' | 'INVESTIGATING',
        serviceName: alert.source || 'opsgenie',
        startedAt: alert.createdAt ? new Date(alert.createdAt) : new Date(),
        resolvedAt: resolved ? new Date() : null,
        isChangeFailure: true,
      };
    }
    return {
      externalId: payload.id || payload.alert_id || null,
      title: payload.title || payload.alert_title || 'Production incident',
      description: payload.description || payload.body || null,
      severity: (payload.severity || 'SEV2_HIGH') as 'SEV1_CRITICAL' | 'SEV2_HIGH' | 'SEV3_MEDIUM' | 'SEV4_LOW',
      status: (String(payload.status || '').toUpperCase() === 'RESOLVED' ? 'RESOLVED' : 'INVESTIGATING') as 'RESOLVED' | 'INVESTIGATING',
      serviceName: payload.serviceName || payload.service || 'generic',
      startedAt: payload.startedAt ? new Date(payload.startedAt) : new Date(),
      resolvedAt: payload.resolvedAt ? new Date(payload.resolvedAt) : null,
      isChangeFailure: payload.isChangeFailure !== false,
    };
  }
}
