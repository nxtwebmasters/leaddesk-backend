import { safeFetch } from '../../common/security/ssrf';
import crypto from 'crypto';
import { prisma } from '../../common/prisma';
import { decryptSensitiveValue } from '../../common/crypto';
import { NotificationsService } from '../notifications/notifications.service';
import { SlackTeamsService } from './slack-teams.service';
import { PrWatchdogStats, resolveBitbucketBaseUrl } from './integrations.types';
import { PrReviewOrchestratorService } from '../pr-review/pr-review-orchestrator.service';
import { SolutionKnowledgeService } from '../pr-review/solution-knowledge.service';
import { PrFollowUpLifecycleService } from './pr-followup-lifecycle.service';

function revealSecretSafe(raw?: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('v1:') || raw.split(':').length === 3) {
    try {
      return decryptSensitiveValue(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export class GithubWatchdogService {
  /**
   * Verify HMAC-SHA256 signature for GitHub / GitLab webhooks
   */
  public static verifySignature(
    rawPayload: string | Buffer,
    signatureHeader: string | undefined,
    secret: string | null
  ): boolean {
    if (!secret) return true; // Secret optional if not configured
    if (!signatureHeader) return false;

    try {
      const parts = signatureHeader.split('=');
      const sigHash = parts.length === 2 ? parts[1] : signatureHeader;
      const expected = crypto
        .createHmac('sha256', secret)
        .update(rawPayload)
        .digest('hex');

      return crypto.timingSafeEqual(Buffer.from(sigHash, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      return false;
    }
  }

  /**
   * Process inbound GitHub / GitLab webhook
   */
  public static async processWebhook(
    integrationId: string,
    orgId: string,
    eventType: string,
    payload: any,
    options?: { triggerAiReview?: boolean; restoreArchived?: boolean }
  ): Promise<{ handled: boolean; message: string; prRecord?: any }> {
    const integration = await prisma.integration.findUnique({
      where: { id: integrationId },
    });

    if (!integration || !integration.isEnabled) {
      return { handled: false, message: 'Integration not found or disabled' };
    }

    const config = (integration.config as any) || {};
    const slaHours = config.prSlaHours || 24;

    // New activity on a live PR brings it back from the archive. Only real inbound webhooks opt in;
    // pull syncs and reconciliation replay events and must not undo a lead's archiving.
    const restoreArchivedData = (status: string) =>
      options?.restoreArchived && (status === 'OPEN' || status === 'DRAFT')
        ? { archivedAt: null, archivedByUserId: null }
        : {};

    // 1. GitHub Pull Request Event
    if (eventType === 'pull_request') {
      const pr = payload.pull_request;
      const action = payload.action;
      const repo = payload.repository?.full_name || 'unknown-repo';
      const prNumber = pr.number;
      const author = pr.user?.login || 'unknown';
      const reviewers = Array.isArray(pr.requested_reviewers)
        ? pr.requested_reviewers.map((r: any) => r.login)
        : [];

      let status: 'OPEN' | 'MERGED' | 'CLOSED' | 'DRAFT' = 'OPEN';
      if (pr.merged) {
        status = 'MERGED';
      } else if (pr.state === 'closed') {
        status = 'CLOSED';
      } else if (pr.draft) {
        status = 'DRAFT';
      }

      const openedAt = new Date(pr.created_at || Date.now());
      const closedAt = pr.closed_at ? new Date(pr.closed_at) : null;
      const mergedAt = pr.merged_at ? new Date(pr.merged_at) : null;

      const record = await prisma.pullRequestWatch.upsert({
        where: {
          integrationId_repository_prNumber: {
            integrationId,
            repository: repo,
            prNumber,
          },
        },
        create: {
          integrationId,
          orgId,
          provider: 'GITHUB',
          repository: repo,
          prNumber,
          title: pr.title,
          prUrl: pr.html_url,
          authorUsername: author,
          authorEmail: pr.user?.email || null,
          status,
          requestedReviewers: reviewers,
          openedAt,
          closedAt,
          mergedAt,
          isStalled: false,
          lastActivityAt: new Date(),
        },
        update: {
          title: pr.title,
          prUrl: pr.html_url,
          status,
          requestedReviewers: reviewers,
          closedAt,
          mergedAt,
          isStalled: status === 'OPEN' ? undefined : false,
          lastActivityAt: new Date(),
          ...restoreArchivedData(status),
        },
      });

      await PrFollowUpLifecycleService.syncWithPr(
        record,
        options?.restoreArchived ? `pull_request:${action}` : null
      ).catch(() => undefined);

      if (status === 'MERGED' || status === 'CLOSED') {
        await PrReviewOrchestratorService.closeOutSessionForClosedPr(record.id, status).catch(() => false);
      }

      await PrReviewOrchestratorService.notifyPrUpdatedAfterReview({
        prWatchId: record.id,
        headCommitSha: pr.head?.sha,
      }).catch(() => false);

      if (options?.triggerAiReview && status === 'OPEN' && ['opened', 'synchronize', 'reopened'].includes(action)) {
        PrReviewOrchestratorService.handleBitbucketWebhookTrigger({
          orgId,
          prWatchId: record.id,
          eventType: `pull_request:${action}`,
          headCommitSha: pr.head?.sha || null,
        }).catch(() => {});
      }

      if (options?.triggerAiReview && status === 'MERGED') {
        SolutionKnowledgeService.syncRepoDocs({
          orgId,
          integrationId,
          repository: repo,
          branch: pr.base?.ref || undefined,
        }).catch(() => {});
      }

      return {
        handled: true,
        message: `GitHub PR #${prNumber} [${action}] recorded with status ${status}`,
        prRecord: record,
      };
    }

    // GitHub review thread resolved/unresolved is a developer claim, not a verified fix.
    if (eventType === 'pull_request_review_thread') {
      const pr = payload.pull_request;
      const repo = payload.repository?.full_name || 'unknown-repo';
      const prNumber = pr?.number;
      if (!prNumber) {
        return { handled: false, message: 'GitHub review thread event missing pull request number' };
      }
      const watchRecord = await prisma.pullRequestWatch.findUnique({
        where: {
          integrationId_repository_prNumber: {
            integrationId,
            repository: repo,
            prNumber,
          },
        },
      });
      if (!watchRecord) {
        return { handled: true, message: `GitHub PR #${prNumber} review thread ignored; PR is not watched` };
      }
      const resolved = payload.action === 'resolved';
      const threadComments = Array.isArray(payload.thread?.comments) ? payload.thread.comments : [];
      for (const threadComment of threadComments) {
        await PrReviewOrchestratorService.notifyReviewCommentResolution({
          prWatchId: watchRecord.id,
          commentId: threadComment?.id,
          resolved,
          resolvedBy: payload.sender?.login || null,
        }).catch(() => false);
      }
      return {
        handled: true,
        message: `GitHub PR #${prNumber} review thread ${payload.action || 'updated'}`,
        prRecord: watchRecord,
      };
    }

    // 2. GitHub Pull Request Review Event
    if (eventType === 'pull_request_review') {
      const pr = payload.pull_request;
      const review = payload.review;
      const repo = payload.repository?.full_name || 'unknown-repo';
      const prNumber = pr.number;
      const reviewState = review.state; // 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED'
      const reviewSubmittedAt = new Date(review.submitted_at || Date.now());

      let watchRecord = await prisma.pullRequestWatch.findUnique({
        where: {
          integrationId_repository_prNumber: {
            integrationId,
            repository: repo,
            prNumber,
          },
        },
      });

      if (!watchRecord) {
        // Create if missing
        watchRecord = await prisma.pullRequestWatch.create({
          data: {
            integrationId,
            orgId,
            provider: 'GITHUB',
            repository: repo,
            prNumber,
            title: pr.title,
            prUrl: pr.html_url,
            authorUsername: pr.user?.login || 'unknown',
            status: pr.state === 'closed' ? 'CLOSED' : 'OPEN',
            openedAt: new Date(pr.created_at || Date.now()),
            lastActivityAt: new Date(),
          },
        });
      }

      const firstReviewAt = watchRecord.firstReviewAt || reviewSubmittedAt;
      const latencyMinutes = Math.max(
        0,
        Math.round((reviewSubmittedAt.getTime() - watchRecord.openedAt.getTime()) / (1000 * 60))
      );

      const updated = await prisma.pullRequestWatch.update({
        where: { id: watchRecord.id },
        data: {
          reviewState,
          firstReviewAt,
          reviewLatencyMinutes: watchRecord.reviewLatencyMinutes ?? latencyMinutes,
          isStalled: false,
          lastActivityAt: reviewSubmittedAt,
          ...restoreArchivedData(watchRecord.status),
        },
      });

      await PrFollowUpLifecycleService.syncWithPr(
        updated,
        options?.restoreArchived ? `pull_request_review:${reviewState}` : null
      ).catch(() => undefined);

      return {
        handled: true,
        message: `GitHub PR #${prNumber} review [${reviewState}] recorded. Latency: ${latencyMinutes}m`,
        prRecord: updated,
      };
    }

    // 3. GitLab Merge Request Event
    if (eventType === 'Merge Request Hook' || payload.object_kind === 'merge_request') {
      const mr = payload.object_attributes;
      const repo = payload.project?.path_with_namespace || 'unknown-gitlab-repo';
      const prNumber = mr.iid;

      let status: 'OPEN' | 'MERGED' | 'CLOSED' | 'DRAFT' = 'OPEN';
      if (mr.state === 'merged') status = 'MERGED';
      else if (mr.state === 'closed') status = 'CLOSED';
      else if (mr.work_in_progress) status = 'DRAFT';

      const openedAt = new Date(mr.created_at || Date.now());
      const closedAt = mr.state === 'closed' || mr.state === 'merged' ? new Date(mr.updated_at) : null;

      const record = await prisma.pullRequestWatch.upsert({
        where: {
          integrationId_repository_prNumber: {
            integrationId,
            repository: repo,
            prNumber,
          },
        },
        create: {
          integrationId,
          orgId,
          provider: 'GITLAB',
          repository: repo,
          prNumber,
          title: mr.title,
          prUrl: mr.url,
          authorUsername: payload.user?.username || 'gitlab-user',
          status,
          openedAt,
          closedAt,
          mergedAt: mr.state === 'merged' ? closedAt : null,
          lastActivityAt: new Date(),
        },
        update: {
          title: mr.title,
          status,
          closedAt,
          mergedAt: mr.state === 'merged' ? closedAt : null,
          isStalled: status === 'OPEN' ? undefined : false,
          lastActivityAt: new Date(),
          ...restoreArchivedData(status),
        },
      });

      await PrFollowUpLifecycleService.syncWithPr(
        record,
        options?.restoreArchived ? `merge_request:${String(mr.action || 'update').toLowerCase()}` : null
      ).catch(() => undefined);

      if (status === 'MERGED' || status === 'CLOSED') {
        await PrReviewOrchestratorService.closeOutSessionForClosedPr(record.id, status).catch(() => false);
      }

      await PrReviewOrchestratorService.notifyPrUpdatedAfterReview({
        prWatchId: record.id,
        headCommitSha: mr.last_commit?.id,
      }).catch(() => false);

      if (options?.triggerAiReview && status === 'OPEN' && ['open', 'update', 'reopen'].includes(String(mr.action || '').toLowerCase())) {
        PrReviewOrchestratorService.handleBitbucketWebhookTrigger({
          orgId,
          prWatchId: record.id,
          eventType: `merge_request:${String(mr.action).toLowerCase()}`,
          headCommitSha: mr.last_commit?.id || null,
        }).catch(() => {});
      }

      if (options?.triggerAiReview && status === 'MERGED') {
        SolutionKnowledgeService.syncRepoDocs({
          orgId,
          integrationId,
          repository: repo,
          branch: mr.target_branch || undefined,
        }).catch(() => {});
      }

      return {
        handled: true,
        message: `GitLab MR !${prNumber} recorded with status ${status}`,
        prRecord: record,
      };
    }

    if (eventType === 'Note Hook' || payload.object_kind === 'note') {
      const note = payload.object_attributes || {};
      if (note.noteable_type && note.noteable_type !== 'MergeRequest') {
        return { handled: false, message: `Ignored GitLab note on ${note.noteable_type}` };
      }
      const repo = payload.project?.path_with_namespace || 'unknown-gitlab-repo';
      const prNumber = payload.merge_request?.iid || note.noteable_iid;
      if (!prNumber || note.resolved === undefined) {
        return { handled: false, message: 'GitLab note event did not include merge request resolution state' };
      }
      const watchRecord = await prisma.pullRequestWatch.findUnique({
        where: {
          integrationId_repository_prNumber: {
            integrationId,
            repository: repo,
            prNumber: Number(prNumber),
          },
        },
      });
      if (!watchRecord) {
        return { handled: true, message: `GitLab MR !${prNumber} note ignored; MR is not watched` };
      }
      await PrReviewOrchestratorService.notifyReviewCommentResolution({
        prWatchId: watchRecord.id,
        commentId: note.id,
        resolved: Boolean(note.resolved),
        resolvedBy: payload.user?.username || null,
      }).catch(() => false);
      return {
        handled: true,
        message: `GitLab MR !${prNumber} discussion resolution recorded`,
        prRecord: watchRecord,
      };
    }

    // 4. Bitbucket Pull Request Events (Cloud & Server)
    if (eventType.startsWith('pullrequest:') || (payload.pullrequest && integration.provider === 'BITBUCKET')) {
      const pr = payload.pullrequest;
      if (!pr) return { handled: false, message: 'Missing pullrequest object in Bitbucket payload' };

      const repo = payload.repository?.full_name || integration.externalOrg || 'bitbucket-repo';
      const prNumber = Number(pr.id);
      const author = pr.author?.nickname || pr.author?.username || pr.author?.display_name || 'bitbucket-user';
      const reviewers = Array.isArray(pr.reviewers)
        ? pr.reviewers.map((r: any) => r.nickname || r.username || r.display_name).filter(Boolean)
        : [];

      let status: 'OPEN' | 'MERGED' | 'CLOSED' | 'DRAFT' = 'OPEN';
      const rawState = String(pr.state || '').toUpperCase();
      if (rawState === 'MERGED' || eventType === 'pullrequest:fulfilled') {
        status = 'MERGED';
      } else if (rawState === 'DECLINED' || rawState === 'SUPERSEDED' || eventType === 'pullrequest:rejected') {
        status = 'CLOSED';
      }

      const openedAt = new Date(pr.created_on || Date.now());
      const closedAt = status === 'MERGED' || status === 'CLOSED' ? new Date(pr.updated_on || Date.now()) : null;
      const prUrl = pr.links?.html?.href || `https://bitbucket.org/${repo}/pull-requests/${prNumber}`;
      const isReviewEvent = eventType === 'pullrequest:approved' || eventType === 'pullrequest:comment_created';
      const reviewStateByEvent: Record<string, string> = {
        'pullrequest:approved': 'APPROVED',
        'pullrequest:changes_request_created': 'CHANGES_REQUESTED',
        'pullrequest:unapproved': 'PENDING',
        'pullrequest:changes_request_removed': 'PENDING',
      };
      const reviewState = reviewStateByEvent[eventType];

      const existingPr = await prisma.pullRequestWatch.findUnique({
        where: { integrationId_repository_prNumber: { integrationId, repository: repo, prNumber } },
      });

      const now = new Date();
      const firstReviewAt = isReviewEvent
        ? existingPr?.firstReviewAt || now
        : existingPr?.firstReviewAt || null;
      const reviewLatencyMinutes = firstReviewAt
        ? Math.round((firstReviewAt.getTime() - openedAt.getTime()) / (1000 * 60))
        : existingPr?.reviewLatencyMinutes || null;

      const record = await prisma.pullRequestWatch.upsert({
        where: {
          integrationId_repository_prNumber: { integrationId, repository: repo, prNumber },
        },
        create: {
          integrationId,
          orgId,
          provider: 'BITBUCKET',
          repository: repo,
          prNumber,
          title: pr.title || `PR #${prNumber}`,
          prUrl,
          authorUsername: author,
          status,
          requestedReviewers: reviewers,
          openedAt,
          closedAt,
          mergedAt: status === 'MERGED' ? closedAt : null,
          firstReviewAt,
          reviewLatencyMinutes,
          isStalled: false,
          lastActivityAt: now,
        },
        update: {
          title: pr.title || `PR #${prNumber}`,
          prUrl,
          status,
          requestedReviewers: reviewers,
          closedAt,
          mergedAt: status === 'MERGED' ? closedAt : null,
          firstReviewAt,
          reviewLatencyMinutes,
          reviewState,
          isStalled: isReviewEvent || status !== 'OPEN' ? false : undefined,
          lastActivityAt: now,
          ...restoreArchivedData(status),
        },
      });

      await PrFollowUpLifecycleService.syncWithPr(
        record,
        options?.restoreArchived ? eventType : null
      ).catch(() => undefined);

      if (status === 'MERGED' || status === 'CLOSED') {
        await PrReviewOrchestratorService.closeOutSessionForClosedPr(record.id, status).catch(() => false);
      }

      await PrReviewOrchestratorService.notifyPrUpdatedAfterReview({
        prWatchId: record.id,
        headCommitSha: pr.source?.commit?.hash,
      }).catch(() => false);

      if (eventType === 'pullrequest:comment_resolved') {
        await PrReviewOrchestratorService.notifyReviewCommentResolution({
          prWatchId: record.id,
          commentId: payload.comment?.id,
          resolved: true,
          resolvedBy: payload.actor?.display_name || payload.actor?.nickname || null,
        }).catch(() => false);
      }

      if (eventType === 'pullrequest:comment_reopened') {
        await PrReviewOrchestratorService.notifyReviewCommentResolution({
          prWatchId: record.id,
          commentId: payload.comment?.id,
          resolved: false,
          resolvedBy: payload.actor?.display_name || payload.actor?.nickname || null,
        }).catch(() => false);
      }

      if (options?.triggerAiReview && status === 'OPEN') {
        const headCommitSha = pr.source?.commit?.hash || null;
        PrReviewOrchestratorService.handleBitbucketWebhookTrigger({
          orgId,
          prWatchId: record.id,
          eventType,
          headCommitSha,
        }).catch(() => {});
      }

      if (options?.triggerAiReview && status === 'MERGED') {
        SolutionKnowledgeService.syncRepoDocs({
          orgId,
          integrationId,
          repository: repo,
          branch: pr.destination?.branch?.name || undefined,
        }).catch(() => {});
      }

      return {
        handled: true,
        message: `Bitbucket PR #${prNumber} recorded with status ${status}`,
        prRecord: record,
      };
    }

    return { handled: false, message: `Ignored event: ${eventType}` };
  }

  /**
   * Periodic SLA Scanner: Identifies stalled PRs and generates alerts / follow-ups
   */
  public static async scanStalledPrs(orgId: string): Promise<{
    scanned: number;
    stalledCount: number;
    newlyStalled: any[];
  }> {
    const integrations = await prisma.integration.findMany({
      where: { orgId, isEnabled: true, provider: { in: ['GITHUB', 'GITLAB', 'BITBUCKET'] } },
    });

    const newlyStalled: any[] = [];
    let totalScanned = 0;

    for (const integration of integrations) {
      const config = (integration.config as any) || {};
      const slaHours = config.prSlaHours || 24;
      const slaThreshold = new Date(Date.now() - slaHours * 60 * 60 * 1000);

      // Find open PRs older than SLA threshold with no review (archived PRs are intentionally silenced)
      const candidatePrs = await prisma.pullRequestWatch.findMany({
        where: {
          integrationId: integration.id,
          status: 'OPEN',
          archivedAt: null,
          firstReviewAt: null,
          openedAt: { lt: slaThreshold },
        },
      });

      totalScanned += candidatePrs.length;

      for (const pr of candidatePrs) {
        if (!pr.isStalled) {
          const updated = await prisma.pullRequestWatch.update({
            where: { id: pr.id },
            data: {
              isStalled: true,
              slaBreachedAt: pr.slaBreachedAt || new Date(),
            },
          });
          newlyStalled.push(updated);

          // Automated FollowUp / Alert generation + Slack/Teams + Push Notification
          if (config.autoFollowUpOnStall !== false) {
            const admins = await prisma.orgMembership.findMany({
              where: { orgId, isActive: true, role: { in: ['OWNER', 'ORG_ADMIN', 'MANAGER'] } },
              take: 5,
            });

            const overdueHours = Math.round((Date.now() - pr.openedAt.getTime()) / (1000 * 60 * 60));
            const primaryAdmin = admins[0];

            const hasOpenFollowUp = await prisma.followUp.findFirst({
              where: { pullRequestWatchId: pr.id, status: { in: ['OPEN', 'WAITING'] } },
              select: { id: true },
            });

            if (primaryAdmin && !hasOpenFollowUp) {
              await prisma.followUp.create({
                data: {
                  pullRequestWatchId: pr.id,
                  contactName: `@${pr.authorUsername}`,
                  subject: `Review Bottleneck: PR #${pr.prNumber} in ${pr.repository} (${overdueHours}h overdue)`,
                  context: `Pull Request "${pr.title}" has breached the ${slaHours}-hour review SLA.\nPR URL: ${pr.prUrl}\nAuthor: @${pr.authorUsername}\nRequested Reviewers: ${pr.requestedReviewers.join(', ') || 'None assigned'}`,
                  status: 'OPEN',
                  nextFollowUpAt: new Date(Date.now() + 8 * 60 * 60 * 1000),
                  userId: primaryAdmin.userId,
                },
              });
            }

            await Promise.allSettled([
              ...admins.map((m) =>
                NotificationsService.sendToUser(m.userId, {
                  title: `⚠️ PR #${pr.prNumber} Review SLA Breached`,
                  body: `${pr.repository}: "${pr.title}" by @${pr.authorUsername} has waited ${overdueHours}h without a first review.`,
                  type: 'GENERAL',
                  actionUrl: '/integrations',
                  urgent: true,
                  pullRequestWatchId: pr.id,
                })
              ),
              SlackTeamsService.broadcastToOrgChannels(orgId, {
                title: `PR Review SLA Breached (${pr.repository} #${pr.prNumber})`,
                message: `"${pr.title}" by @${pr.authorUsername} is ${overdueHours}h past opening with no review (SLA: ${slaHours}h).`,
                url: pr.prUrl,
                level: 'warning',
              }),
            ]);
          }
        }
      }
    }

    // Close follow-ups whose PR was reviewed, merged, closed or archived since they were raised
    await PrFollowUpLifecycleService.sweepOrg(orgId).catch(() => 0);

    return {
      scanned: totalScanned,
      stalledCount: newlyStalled.length,
      newlyStalled,
    };
  }

  /**
   * Active Pull Sync from GitHub / GitLab APIs (no incoming webhook strictly required)
   */
  public static async pullSync(integrationId: string): Promise<{
    syncedCount: number;
    repositoriesScanned: number;
    message: string;
  }> {
    const integration = await prisma.integration.findUnique({ where: { id: integrationId } });
    if (!integration) throw new Error('Integration not found');

    const token = revealSecretSafe(integration.apiKey);
    if (!token) {
      throw new Error(`API token required to pull-sync ${integration.provider}. Add an API token in Integrations settings.`);
    }

    const config = (integration.config as any) || {};
    let syncedCount = 0;
    let repositoriesScanned = 0;
    let reconcile = { checked: 0, merged: 0, closed: 0, unreachable: 0 };
    const seenOpen = new Set<string>();

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const ghHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Nxt Work Suite-PR-Watchdog/1.0',
      };

      let repos: string[] = Array.isArray(config.repositories) ? config.repositories.filter(Boolean) : [];
      if (repos.length === 0 && integration.externalOrg) {
        repos = integration.externalOrg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.includes('/'));
      }

      if (repos.length === 0) {
        const repoUrl = integration.externalOrg && !integration.externalOrg.includes('/')
          ? `${apiBase}/orgs/${encodeURIComponent(integration.externalOrg)}/repos?sort=updated&per_page=8`
          : `${apiBase}/user/repos?sort=updated&per_page=8`;
        const rRes = await safeFetch(repoUrl, { headers: ghHeaders });
        if (!rRes.ok) {
          throw new Error(`GitHub API error (${rRes.status}) listing repositories`);
        }
        const rJson: any = await rRes.json();
        if (Array.isArray(rJson)) {
          repos = rJson.map((r: any) => r.full_name).filter(Boolean);
        }
      }

      repositoriesScanned = repos.length;
      for (const fullRepo of repos.slice(0, 10)) {
        const prRes = await safeFetch(`${apiBase}/repos/${fullRepo}/pulls?state=open&per_page=20`, {
          headers: ghHeaders,
        });
        if (!prRes.ok) continue;
        const prs: any = await prRes.json();
        if (!Array.isArray(prs)) continue;

        for (const pr of prs) {
          await this.processWebhook(integration.id, integration.orgId, 'pull_request', {
            action: 'synchronize',
            repository: { full_name: fullRepo },
            pull_request: pr,
          });
          seenOpen.add(`${fullRepo}#${pr.number}`);
          syncedCount++;
        }
      }

      reconcile = await this.reconcileTrackedPrs(
        integration.id,
        integration.orgId,
        seenOpen,
        (tracked) => safeFetch(`${apiBase}/repos/${tracked.repository}/pulls/${tracked.prNumber}`, { headers: ghHeaders }),
        (tracked, pr) => ({
          eventType: 'pull_request',
          payload: { action: 'synchronize', repository: { full_name: tracked.repository }, pull_request: pr },
        })
      );
    } else if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const mrRes = await safeFetch(`${baseUrl}/api/v4/merge_requests?scope=all&state=opened&per_page=30`, {
        headers: { 'PRIVATE-TOKEN': token },
      });
      if (!mrRes.ok) {
        throw new Error(`GitLab API error (${mrRes.status}) fetching merge requests`);
      }
      const mrs: any = await mrRes.json();
      if (Array.isArray(mrs)) {
        const repoSet = new Set<string>();
        for (const mr of mrs) {
          const repoName = mr.references?.full?.split('!')[0] || integration.externalOrg || 'gitlab-project';
          repoSet.add(repoName);
          await this.processWebhook(
            integration.id,
            integration.orgId,
            'Merge Request Hook',
            this.buildGitLabMrPayload(repoName, mr)
          );
          seenOpen.add(`${repoName}#${mr.iid}`);
          syncedCount++;
        }
        repositoriesScanned = repoSet.size;
      }

      reconcile = await this.reconcileTrackedPrs(
        integration.id,
        integration.orgId,
        seenOpen,
        (tracked) =>
          safeFetch(`${baseUrl}/api/v4/projects/${encodeURIComponent(tracked.repository)}/merge_requests/${tracked.prNumber}`, {
            headers: { 'PRIVATE-TOKEN': token },
          }),
        (tracked, mr) => ({
          eventType: 'Merge Request Hook',
          payload: this.buildGitLabMrPayload(tracked.repository, mr),
        })
      );
    } else if (integration.provider === 'BITBUCKET') {
      const { baseUrl: apiBase } = resolveBitbucketBaseUrl(config.baseApiUrl);
      const authHeader = config.apiEmail
        ? `Basic ${Buffer.from(`${config.apiEmail}:${token}`).toString('base64')}`
        : `Bearer ${token}`;
      const bbHeaders = { Authorization: authHeader, Accept: 'application/json' };

      let repos: string[] = Array.isArray(config.repositories) ? config.repositories.filter(Boolean) : [];
      if (repos.length === 0 && integration.externalOrg) {
        repos = integration.externalOrg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.includes('/'));
      }

      if (repos.length === 0 && integration.externalOrg && !integration.externalOrg.includes('/')) {
        const rRes = await safeFetch(`${apiBase}/repositories/${encodeURIComponent(integration.externalOrg)}?pagelen=10`, {
          headers: bbHeaders,
        });
        if (rRes.ok) {
          const rJson: any = await rRes.json();
          repos = (rJson.values || []).map((r: any) => r.full_name).filter(Boolean);
        }
      }

      repositoriesScanned = repos.length;
      for (const fullRepo of repos.slice(0, 10)) {
        const prRes = await safeFetch(`${apiBase}/repositories/${fullRepo}/pullrequests?state=OPEN&pagelen=20`, {
          headers: bbHeaders,
        });
        if (!prRes.ok) continue;
        const prJson: any = await prRes.json();
        const prs = prJson.values || [];
        for (const pr of prs) {
          await this.processWebhook(integration.id, integration.orgId, 'pullrequest:updated', {
            repository: { full_name: fullRepo },
            pullrequest: pr,
          });
          seenOpen.add(`${fullRepo}#${pr.id}`);
          syncedCount++;
        }
      }

      reconcile = await this.reconcileTrackedPrs(
        integration.id,
        integration.orgId,
        seenOpen,
        (tracked) => safeFetch(`${apiBase}/repositories/${tracked.repository}/pullrequests/${tracked.prNumber}`, { headers: bbHeaders }),
        (tracked, pr) => ({
          eventType: 'pullrequest:updated',
          payload: { repository: { full_name: tracked.repository }, pullrequest: pr },
        })
      );
    }

    await this.scanStalledPrs(integration.orgId);

    const reconcileNote =
      reconcile.checked > 0
        ? ` Reconciled ${reconcile.checked} PR(s) no longer open in the open list: ${reconcile.merged} merged, ${reconcile.closed} closed${reconcile.unreachable ? `, ${reconcile.unreachable} unreachable` : ''}.`
        : '';

    return {
      syncedCount,
      repositoriesScanned,
      message: `Synced ${syncedCount} open PR/MR(s) across ${repositoriesScanned} repository(s).${reconcileNote}`,
    };
  }

  private static buildGitLabMrPayload(repoName: string, mr: any) {
    return {
      object_kind: 'merge_request',
      project: { path_with_namespace: repoName },
      user: { username: mr.author?.username || 'gitlab-user' },
      object_attributes: {
        iid: mr.iid,
        title: mr.title,
        url: mr.web_url,
        state: mr.state,
        work_in_progress: !!mr.draft || !!mr.work_in_progress,
        created_at: mr.created_at,
        updated_at: mr.updated_at,
        last_commit: { id: mr.sha || mr.last_commit?.id },
      },
    };
  }

  /**
   * Pull sync only lists OPEN PRs, so a tracked PR that was merged/declined on the provider
   * would otherwise stay OPEN (and its review "pending approval") forever. This re-fetches each
   * tracked OPEN/DRAFT PR missing from the open list and routes it through the normal webhook mapping,
   * and also clears pending reviews of PRs that are already MERGED/CLOSED locally.
   */
  private static async reconcileTrackedPrs(
    integrationId: string,
    orgId: string,
    seenOpen: Set<string>,
    fetchOne: (tracked: { repository: string; prNumber: number }) => Promise<Response>,
    toEvent: (tracked: { repository: string; prNumber: number }, remote: any) => { eventType: string; payload: any }
  ): Promise<{ checked: number; merged: number; closed: number; unreachable: number }> {
    const result = { checked: 0, merged: 0, closed: 0, unreachable: 0 };
    const MAX_PER_SYNC = 50;

    try {
      const staleSessions = await prisma.aiPrReviewSession.findMany({
        where: {
          integrationId,
          status: { in: ['AWAITING_HUMAN_APPROVAL', 'DRAFT_SAVED'] },
          pullRequestWatch: { status: { in: ['MERGED', 'CLOSED'] } },
        },
        select: { pullRequestWatchId: true, pullRequestWatch: { select: { status: true } } },
      });
      for (const s of staleSessions) {
        const outcome = s.pullRequestWatch.status === 'MERGED' ? 'MERGED' : 'CLOSED';
        await PrReviewOrchestratorService.closeOutSessionForClosedPr(s.pullRequestWatchId, outcome).catch(() => false);
      }

      const tracked = await prisma.pullRequestWatch.findMany({
        where: { integrationId, status: { in: ['OPEN', 'DRAFT'] } },
        orderBy: { updatedAt: 'asc' },
        select: { repository: true, prNumber: true },
      });
      const missing = tracked.filter((t) => !seenOpen.has(`${t.repository}#${t.prNumber}`)).slice(0, MAX_PER_SYNC);

      for (const pr of missing) {
        result.checked++;
        try {
          const res = await fetchOne(pr);
          if (!res.ok) {
            result.unreachable++;
            continue;
          }
          const remote = await res.json();
          const event = toEvent(pr, remote);
          const out = await this.processWebhook(integrationId, orgId, event.eventType, event.payload);
          const nextStatus = out.prRecord?.status;
          if (nextStatus === 'MERGED') result.merged++;
          else if (nextStatus === 'CLOSED') result.closed++;
        } catch {
          result.unreachable++;
        }
      }
    } catch (err: any) {
      console.warn(`[PR Reconcile Skipped] integration=${integrationId}: ${err?.message || err}`);
    }

    return result;
  }

  /**
   * Fetch PR Watchdog analytics and latency metrics
   */
  public static async getWatchdogStats(orgId: string): Promise<PrWatchdogStats> {
    const prs = await prisma.pullRequestWatch.findMany({
      where: { orgId },
      orderBy: { openedAt: 'desc' },
      take: 200,
    });

    // Open and stalled counters follow the main PR list, so archived PRs are left out of them
    const activePrs = prs.filter((p) => !p.archivedAt);
    const archivedCount = await prisma.pullRequestWatch.count({ where: { orgId, archivedAt: { not: null } } });

    const totalTracked = prs.length;
    const openCount = activePrs.filter((p) => p.status === 'OPEN').length;
    const stalledCount = activePrs.filter((p) => p.isStalled && p.status === 'OPEN').length;
    const mergedCount = prs.filter((p) => p.status === 'MERGED').length;

    const latencyValues = prs
      .filter((p) => p.reviewLatencyMinutes !== null && p.reviewLatencyMinutes !== undefined)
      .map((p) => p.reviewLatencyMinutes!);

    const avgReviewLatencyMinutes =
      latencyValues.length > 0
        ? Math.round(latencyValues.reduce((a, b) => a + b, 0) / latencyValues.length)
        : 0;

    const breachedCount = prs.filter((p) => p.slaBreachedAt !== null).length;
    const slaBreachRatePercent =
      totalTracked > 0 ? Math.round((breachedCount / totalTracked) * 100) : 0;

    // Per repository breakdown
    const repoMap = new Map<
      string,
      { open: number; stalled: number; latencies: number[] }
    >();

    for (const pr of prs) {
      if (!repoMap.has(pr.repository)) {
        repoMap.set(pr.repository, { open: 0, stalled: 0, latencies: [] });
      }
      const entry = repoMap.get(pr.repository)!;
      if (pr.status === 'OPEN' && !pr.archivedAt) entry.open++;
      if (pr.isStalled && pr.status === 'OPEN' && !pr.archivedAt) entry.stalled++;
      if (pr.reviewLatencyMinutes) entry.latencies.push(pr.reviewLatencyMinutes);
    }

    const repositories = Array.from(repoMap.entries()).map(([repository, data]) => ({
      repository,
      openPrs: data.open,
      stalledPrs: data.stalled,
      avgLatencyMinutes:
        data.latencies.length > 0
          ? Math.round(data.latencies.reduce((a, b) => a + b, 0) / data.latencies.length)
          : 0,
    }));

    return {
      totalTracked,
      openCount,
      stalledCount,
      mergedCount,
      avgReviewLatencyMinutes,
      slaBreachRatePercent,
      archivedCount,
      repositories,
    };
  }
}
