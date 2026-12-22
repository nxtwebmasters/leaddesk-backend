// ai_generated_code: Ingest CI/CD deployment and incident-manager webhooks into DORA telemetry
import { prisma } from '../../common/prisma';
import { DoraService } from './dora.service';

export class EngOpsWebhookService {
  public static async ingestDeployment(orgId: string, provider: string, payload: any) {
    const parsed = this.parseDeployment(provider, payload);
    let leadTimeMinutes = parsed.leadTimeMinutes;
    let pullRequestWatchId: string | null = null;

    if (parsed.commitSha || parsed.prNumber) {
      const pr = await prisma.pullRequestWatch.findFirst({
        where: {
          orgId,
          ...(parsed.repository ? { repository: parsed.repository } : {}),
          ...(parsed.prNumber ? { prNumber: parsed.prNumber } : {}),
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (pr) {
        pullRequestWatchId = pr.id;
        const start = pr.openedAt || pr.createdAt;
        if (start) {
          leadTimeMinutes = Math.max(0, Math.round((Date.now() - new Date(start).getTime()) / 60000));
        }
      }
    }

    return DoraService.recordDeployment(orgId, {
      serviceName: parsed.serviceName,
      version: parsed.version,
      environment: parsed.environment as 'PRODUCTION' | 'STAGING' | 'CANARY',
      status: parsed.status as 'SUCCESS' | 'FAILED' | 'ROLLED_BACK',
      commitSha: parsed.commitSha,
      commitMessage: parsed.commitMessage,
      leadTimeMinutes,
      deployedBy: parsed.deployedBy || provider,
      workspaceId: null,
    }).then(async (dep) => {
      if (pullRequestWatchId) {
        await prisma.deployment.update({
          where: { id: dep.id },
          data: { pullRequestWatchId },
        }).catch(() => {});
      }
      return dep;
    });
  }

  public static async ingestIncident(orgId: string, provider: string, payload: any) {
    const parsed = this.parseIncident(provider, payload);
    if (parsed.externalId) {
      const existing = await prisma.incident.findFirst({
        where: { orgId, title: parsed.title, serviceName: parsed.serviceName, status: { not: 'RESOLVED' } },
      });
      if (existing && parsed.status === 'RESOLVED') {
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

  private static parseDeployment(provider: string, payload: any) {
    const p = String(provider || '').toUpperCase();
    if (p === 'GITHUB') {
      const dep = payload.deployment || payload.workflow_run || payload;
      return {
        serviceName: dep.environment || payload.repository?.name || 'github-actions',
        version: dep.sha || payload.after || dep.head_sha || 'unknown',
        environment: (String(dep.environment || 'PRODUCTION').toUpperCase().includes('PROD') ? 'PRODUCTION' : 'STAGING') as 'PRODUCTION' | 'STAGING',
        status: (['failure', 'FAILED', 'error'].includes(String(payload.deployment_status?.state || dep.conclusion || payload.status))
          ? 'FAILED'
          : 'SUCCESS') as 'FAILED' | 'SUCCESS',
        commitSha: dep.sha || payload.after || dep.head_sha || null,
        commitMessage: payload.head_commit?.message || dep.display_title || null,
        repository: payload.repository?.full_name || null,
        prNumber: payload.pull_request?.number || null,
        deployedBy: payload.sender?.login || 'GitHub',
        leadTimeMinutes: null as number | null,
      };
    }
    if (p === 'GITLAB') {
      const attrs = payload.object_attributes || payload;
      return {
        serviceName: payload.project?.name || 'gitlab-ci',
        version: attrs.sha || 'unknown',
        environment: (String(attrs.environment || payload.environment || 'PRODUCTION').toUpperCase().includes('PROD')
          ? 'PRODUCTION'
          : 'STAGING') as 'PRODUCTION' | 'STAGING',
        status: (attrs.status === 'failed' ? 'FAILED' : 'SUCCESS') as 'FAILED' | 'SUCCESS',
        commitSha: attrs.sha || null,
        commitMessage: attrs.name || null,
        repository: payload.project?.path_with_namespace || null,
        prNumber: null,
        deployedBy: payload.user?.username || 'GitLab',
        leadTimeMinutes: attrs.duration ? Math.round(Number(attrs.duration) / 60) : null,
      };
    }
    return {
      serviceName: payload.serviceName || payload.repository || 'bitbucket-pipelines',
      version: payload.commitSha || payload.commit_status?.commit?.hash || 'unknown',
      environment: 'PRODUCTION' as const,
      status: (['FAILED', 'STOPPED'].includes(String(payload.state || payload.status).toUpperCase()) ? 'FAILED' : 'SUCCESS') as 'FAILED' | 'SUCCESS',
      commitSha: payload.commitSha || payload.commit_status?.commit?.hash || null,
      commitMessage: payload.commitMessage || null,
      repository: payload.repository?.full_name || payload.repository || null,
      prNumber: payload.pullrequest?.id || null,
      deployedBy: 'Bitbucket',
      leadTimeMinutes: null as number | null,
    };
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
