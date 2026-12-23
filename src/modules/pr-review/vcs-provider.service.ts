import { Integration } from '@prisma/client';
import { decryptSensitiveValue } from '../../common/crypto';
import { BitbucketClientService } from './bitbucket-client.service';
import { splitBitbucketDiffByFilePure } from './pr-review-utils';
import {
  BitbucketCommitInfo,
  BitbucketDiffStatEntry,
  BitbucketExistingComment,
  BitbucketPrContext,
  MergeStrategyType,
  PullRequestMergeResult,
} from './pr-review.types';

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

async function vcsFetch(url: string, init: RequestInit = {}): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export class VcsProviderService {
  public static isSupportedProvider(provider: string): boolean {
    return ['BITBUCKET', 'GITHUB', 'GITLAB'].includes(provider);
  }

  public static async getPullRequestContext(
    integration: Integration,
    repository: string,
    prNumber: number,
    maxDiffBytes = 180000
  ): Promise<BitbucketPrContext> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.getPullRequestContext(integration, repository, prNumber, maxDiffBytes);
    }
    if (integration.provider === 'GITHUB') {
      return this.getGitHubPrContext(integration, repository, prNumber, maxDiffBytes);
    }
    if (integration.provider === 'GITLAB') {
      return this.getGitLabMrContext(integration, repository, prNumber, maxDiffBytes);
    }
    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  /**
   * Commits reachable from includeRef but not from excludeRef (newest first, capped by limit).
   * Used for "new commits since review" and for "how far behind the destination" checks.
   */
  public static async listCommitsBetween(
    integration: Integration,
    repository: string,
    includeRef: string,
    excludeRef: string,
    limit = 20
  ): Promise<Array<{ sha: string; message: string; author: string }>> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.listCommitsBetween(integration, repository, includeRef, excludeRef, limit);
    }
    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      // GitHub three-dot compare: commits in `head` that are not in `base`
      const res = await vcsFetch(`${apiBase}/repos/${repository}/compare/${excludeRef}...${includeRef}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
      });
      if (!res.ok) throw new Error(`GitHub compare failed (${res.status})`);
      const data: any = await res.json();
      return (data.commits || []).slice(-limit).reverse().map((c: any) => ({
        sha: c.sha || '',
        message: String(c.commit?.message || '').trim(),
        author: c.commit?.author?.name || c.author?.login || '',
      }));
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/repository/compare?from=${encodeURIComponent(excludeRef)}&to=${encodeURIComponent(includeRef)}`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) throw new Error(`GitLab compare failed (${res.status})`);
      const data: any = await res.json();
      return (data.commits || []).slice(0, limit).map((c: any) => ({
        sha: c.id || '',
        message: String(c.message || c.title || '').trim(),
        author: c.author_name || '',
      }));
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  /**
   * Freshness of the PR source branch against its destination, checked live before merging or reviewing.
   * behindBy/hasConflicts are null when the provider cannot answer.
   */
  public static async getBranchFreshness(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ behindBy: number | null; hasConflicts: boolean | null }> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.getBranchFreshness(integration, repository, prNumber);
    }
    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Nxt Work Suite-AiReview/1.0',
      };
      const prRes = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}`, { headers });
      if (!prRes.ok) throw new Error(`GitHub PR check failed (${prRes.status})`);
      const pr: any = await prRes.json();

      let behindBy: number | null = null;
      if (pr.base?.sha && pr.head?.sha) {
        const cmp = await vcsFetch(`${apiBase}/repos/${repository}/compare/${pr.base.sha}...${pr.head.sha}`, { headers });
        if (cmp.ok) {
          const data: any = await cmp.json();
          behindBy = Number(data.behind_by ?? 0);
        }
      }
      // mergeable is null while GitHub is still computing it; mergeable_state 'dirty' means conflicts
      const hasConflicts =
        pr.mergeable_state === 'dirty' || pr.mergeable === false ? true : pr.mergeable === true ? false : null;
      return { behindBy, hasConflicts };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) throw new Error(`GitLab MR check failed (${res.status})`);
      const mr: any = await res.json();
      return {
        behindBy: typeof mr.diverged_commits_count === 'number' ? mr.diverged_commits_count : null,
        hasConflicts: typeof mr.has_conflicts === 'boolean' ? mr.has_conflicts : null,
      };
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  public static async getPullRequestHeadState(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ state: string; headCommitSha: string; title: string }> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.getPullRequestHeadState(integration, repository, prNumber);
    }
    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const res = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
      });
      if (!res.ok) throw new Error(`GitHub PR check failed (${res.status})`);
      const pr: any = await res.json();
      return {
        state: pr.merged ? 'MERGED' : String(pr.state || 'open').toUpperCase(),
        headCommitSha: pr.head?.sha || '',
        title: pr.title || '',
      };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) throw new Error(`GitLab MR check failed (${res.status})`);
      const mr: any = await res.json();
      return {
        state: String(mr.state || 'opened').toUpperCase() === 'OPENED' ? 'OPEN' : String(mr.state || '').toUpperCase(),
        headCommitSha: mr.sha || mr.diff_refs?.head_sha || '',
        title: mr.title || '',
      };
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  public static async getRepositoryFile(
    integration: Integration,
    repository: string,
    commitSha: string,
    filePath: string,
    maxChars = 12000
  ): Promise<{ content: string; truncated: boolean } | null> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.getRepositoryFile(integration, repository, commitSha, filePath, maxChars);
    }
    const token = revealSecretSafe(integration.apiKey);
    if (!token || !commitSha || !filePath) return null;
    const config = (integration.config as any) || {};
    const cleanPath = filePath.replace(/^\/+/, '');

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const encoded = cleanPath.split('/').map(encodeURIComponent).join('/');
      const res = await vcsFetch(`${apiBase}/repos/${repository}/contents/${encoded}?ref=${encodeURIComponent(commitSha)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
      });
      if (!res.ok) return null;
      const text = await res.text();
      return { content: text.slice(0, maxChars), truncated: text.length > maxChars };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/repository/files/${encodeURIComponent(cleanPath)}/raw?ref=${encodeURIComponent(commitSha)}`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) return null;
      const text = await res.text();
      return { content: text.slice(0, maxChars), truncated: text.length > maxChars };
    }

    return null;
  }

  public static async listDirectory(
    integration: Integration,
    repository: string,
    commitSha: string,
    dirPath = ''
  ): Promise<string[]> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.listDirectory(integration, repository, commitSha, dirPath);
    }
    const token = revealSecretSafe(integration.apiKey);
    if (!token || !commitSha) return [];
    const config = (integration.config as any) || {};
    const cleanDir = dirPath.replace(/^\/+|\/+$/g, '');

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const encoded = cleanDir ? cleanDir.split('/').map(encodeURIComponent).join('/') : '';
      const res = await vcsFetch(`${apiBase}/repos/${repository}/contents/${encoded}?ref=${encodeURIComponent(commitSha)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
      });
      if (!res.ok) return [];
      const arr: any = await res.json();
      return Array.isArray(arr) ? arr.map((e: any) => String(e.path || '')).filter(Boolean) : [];
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/repository/tree?path=${encodeURIComponent(cleanDir)}&ref=${encodeURIComponent(commitSha)}&per_page=50`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) return [];
      const arr: any = await res.json();
      return Array.isArray(arr) ? arr.map((e: any) => String(e.path || '')).filter(Boolean) : [];
    }

    return [];
  }

  public static async postPullRequestComment(
    integration: Integration,
    repository: string,
    prNumber: number,
    params: { body: string; filePath?: string | null; lineNumber?: number | null; headCommitSha?: string | null }
  ): Promise<{ id: string; raw: any }> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.postPullRequestComment(integration, repository, prNumber, params);
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const ghHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Nxt Work Suite-AiReview/1.0',
      };

      if (params.filePath && params.lineNumber && params.headCommitSha) {
        const inlineRes = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/comments`, {
          method: 'POST',
          headers: ghHeaders,
          body: JSON.stringify({
            body: params.body,
            commit_id: params.headCommitSha,
            path: params.filePath,
            line: params.lineNumber,
            side: 'RIGHT',
          }),
        });
        if (inlineRes.ok) {
          const data: any = await inlineRes.json();
          return { id: String(data.id || ''), raw: data };
        }
      }

      const bodyText = params.filePath
        ? `**\`${params.filePath}${params.lineNumber ? `:${params.lineNumber}` : ''}\`**\n\n${params.body}`
        : params.body;
      const res = await vcsFetch(`${apiBase}/repos/${repository}/issues/${prNumber}/comments`, {
        method: 'POST',
        headers: ghHeaders,
        body: JSON.stringify({ body: bodyText }),
      });
      if (!res.ok) throw new Error(`GitHub comment publish failed (${res.status})`);
      const data: any = await res.json();
      return { id: String(data.id || ''), raw: data };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const bodyText = params.filePath
        ? `**\`${params.filePath}${params.lineNumber ? `:${params.lineNumber}` : ''}\`**\n\n${params.body}`
        : params.body;
      const discussionRes = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/discussions`,
        {
          method: 'POST',
          headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: bodyText }),
        }
      );
      if (discussionRes.ok) {
        const discussion: any = await discussionRes.json();
        const noteId = discussion?.notes?.[0]?.id || discussion?.id || '';
        return { id: String(noteId), raw: discussion };
      }
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/notes`,
        {
          method: 'POST',
          headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: bodyText }),
        }
      );
      if (!res.ok) throw new Error(`GitLab comment publish failed (${res.status})`);
      const data: any = await res.json();
      return { id: String(data.id || ''), raw: data };
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  public static async submitPullRequestDecision(
    integration: Integration,
    repository: string,
    prNumber: number,
    action: 'APPROVE' | 'REQUEST_CHANGES'
  ): Promise<any> {
    if (integration.provider === 'BITBUCKET') {
      return action === 'APPROVE'
        ? BitbucketClientService.approvePullRequest(integration, repository, prNumber)
        : BitbucketClientService.requestChangesPullRequest(integration, repository, prNumber);
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const res = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/reviews`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
        body: JSON.stringify({
          event: action === 'APPROVE' ? 'APPROVE' : 'REQUEST_CHANGES',
          body: action === 'APPROVE' ? 'Approved via Nxt Work Suite Human Review' : 'Changes requested via Nxt Work Suite Human Review',
        }),
      });
      if (!res.ok) throw new Error(`GitHub ${action} failed (${res.status})`);
      return res.json().catch(() => ({ event: action }));
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const endpoint = action === 'APPROVE' ? 'approve' : 'unapprove';
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/${endpoint}`,
        { method: 'POST', headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok && action === 'APPROVE') {
        throw new Error(`GitLab approve failed (${res.status})`);
      }
      return res.json().catch(() => ({ action }));
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  /**
   * ai_generated_code: reports whether the PR currently has "changes requested" on the provider side.
   * GitHub: latest non-comment review per reviewer. GitLab: detailed_merge_status === 'requested_changes'.
   */
  public static async getChangesRequestedState(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ changesRequested: boolean; by: string[] }> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.getChangesRequestedState(integration, repository, prNumber);
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const res = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/reviews?per_page=100`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
      });
      if (!res.ok) throw new Error(`GitHub review check failed (${res.status})`);
      const reviews = (await res.json()) as any[];
      // Reviews are chronological; the last APPROVED / CHANGES_REQUESTED / DISMISSED per user is the effective state
      const latestByUser = new Map<string, string>();
      for (const r of reviews) {
        if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state) && r.user?.login) {
          latestByUser.set(r.user.login, r.state);
        }
      }
      const by = Array.from(latestByUser.entries())
        .filter(([, state]) => state === 'CHANGES_REQUESTED')
        .map(([login]) => login);
      return { changesRequested: by.length > 0, by };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) throw new Error(`GitLab MR check failed (${res.status})`);
      const mr: any = await res.json();
      const requested = mr.detailed_merge_status === 'requested_changes';
      return { changesRequested: requested, by: requested ? ['a reviewer'] : [] };
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  /**
   * ai_generated_code: merges the PR on the provider. headCommitSha is sent where supported so that
   * only the reviewed commit can be merged. Throws with the provider's message if the merge is refused.
   */
  public static async mergePullRequest(
    integration: Integration,
    repository: string,
    prNumber: number,
    opts: { strategy: MergeStrategyType; deleteSourceBranch: boolean; headCommitSha?: string | null }
  ): Promise<PullRequestMergeResult> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.mergePullRequest(integration, repository, prNumber, opts);
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const ghHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Nxt Work Suite-AiReview/1.0',
      };

      // Read branch info before merging (needed only when the lead asked to delete the source branch)
      let headRef: string | null = null;
      let isSameRepoBranch = false;
      if (opts.deleteSourceBranch) {
        const prRes = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}`, { headers: ghHeaders });
        if (prRes.ok) {
          const pr: any = await prRes.json();
          headRef = pr.head?.ref || null;
          isSameRepoBranch = String(pr.head?.repo?.full_name || '').toLowerCase() === repository.toLowerCase();
        }
      }

      const res = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/merge`, {
        method: 'PUT',
        headers: ghHeaders,
        body: JSON.stringify({
          merge_method: opts.strategy === 'SQUASH' ? 'squash' : 'merge',
          ...(opts.headCommitSha ? { sha: opts.headCommitSha } : {}),
        }),
      });
      if (!res.ok) {
        const detail: any = await res.json().catch(() => ({}));
        throw new Error(`GitHub merge failed (${res.status}): ${detail?.message || 'not mergeable'}`);
      }
      const data: any = await res.json().catch(() => ({}));

      let branchDeleted: boolean | null = null;
      let branchDeleteError: string | null = null;
      if (opts.deleteSourceBranch && headRef && isSameRepoBranch) {
        const encodedRef = headRef.split('/').map(encodeURIComponent).join('/');
        const delRes = await vcsFetch(`${apiBase}/repos/${repository}/git/refs/heads/${encodedRef}`, {
          method: 'DELETE',
          headers: ghHeaders,
        });
        branchDeleted = delRes.ok;
        if (!delRes.ok) branchDeleteError = `HTTP ${delRes.status}`;
      }

      return { merged: data.merged !== false, mergeCommitSha: data.sha || null, branchDeleted, branchDeleteError };
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/merge`,
        {
          method: 'PUT',
          headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            squash: opts.strategy === 'SQUASH',
            should_remove_source_branch: opts.deleteSourceBranch,
            ...(opts.headCommitSha ? { sha: opts.headCommitSha } : {}),
          }),
        }
      );
      if (!res.ok) {
        const detail: any = await res.json().catch(() => ({}));
        throw new Error(`GitLab merge failed (${res.status}): ${detail?.message || detail?.error || 'not mergeable'}`);
      }
      const data: any = await res.json().catch(() => ({}));
      return {
        merged: String(data.state || '').toLowerCase() === 'merged',
        pending: String(data.state || '').toLowerCase() !== 'merged',
        mergeCommitSha: data.merge_commit_sha || data.squash_commit_sha || null,
        branchDeleted: opts.deleteSourceBranch ? true : null,
      };
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }

  private static async getGitHubPrContext(
    integration: Integration,
    repository: string,
    prNumber: number,
    maxDiffBytes: number
  ): Promise<BitbucketPrContext> {
    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error('GitHub Personal Access Token is not configured.');
    const config = (integration.config as any) || {};
    const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
    const ghHeaders = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Nxt Work Suite-AiReview/1.0',
    };

    const prRes = await vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}`, { headers: ghHeaders });
    if (!prRes.ok) throw new Error(`Failed to fetch GitHub PR #${prNumber} (${prRes.status})`);
    const pr: any = await prRes.json();

    const [commitsRes, filesRes, diffRes, commentsRes, reviewsRes] = await Promise.all([
      vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/commits?per_page=50`, { headers: ghHeaders }),
      vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/files?per_page=100`, { headers: ghHeaders }),
      vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}`, {
        headers: { ...ghHeaders, Accept: 'application/vnd.github.v3.diff' },
      }),
      vcsFetch(`${apiBase}/repos/${repository}/issues/${prNumber}/comments?per_page=50`, { headers: ghHeaders }),
      vcsFetch(`${apiBase}/repos/${repository}/pulls/${prNumber}/reviews?per_page=50`, { headers: ghHeaders }),
    ]);

    const commits: BitbucketCommitInfo[] = commitsRes.ok
      ? ((await commitsRes.json()) as any[]).map((c) => ({
          hash: c.sha || '',
          message: c.commit?.message || '',
          author: c.commit?.author?.name || c.author?.login || 'author',
          date: c.commit?.author?.date || '',
        }))
      : [];

    const diffStats: BitbucketDiffStatEntry[] = filesRes.ok
      ? ((await filesRes.json()) as any[]).map((f) => ({
          status: f.status || 'modified',
          linesAdded: Number(f.additions || 0),
          linesRemoved: Number(f.deletions || 0),
          filePath: f.filename || '',
        }))
      : [];

    let rawDiff = diffRes.ok ? await diffRes.text() : '';
    const totalDiffBytes = Buffer.byteLength(rawDiff, 'utf8');
    const diffTruncated = totalDiffBytes > maxDiffBytes;
    if (diffTruncated) {
      rawDiff = rawDiff.slice(0, maxDiffBytes);
    }

    const existingComments: BitbucketExistingComment[] = commentsRes.ok
      ? ((await commentsRes.json()) as any[]).map((c) => ({
          id: c.id,
          author: c.user?.login || 'user',
          body: c.body || '',
          createdOn: c.created_at || '',
        }))
      : [];

    const approvals: string[] = reviewsRes.ok
      ? ((await reviewsRes.json()) as any[])
          .filter((r) => r.state === 'APPROVED')
          .map((r) => r.user?.login)
          .filter(Boolean)
      : [];

    const changedFiles = Array.from(
      new Set([
        ...diffStats.map((d) => d.filePath),
        ...splitBitbucketDiffByFilePure(rawDiff).map((c) => c.filePath),
      ])
    ).filter(Boolean);

    return {
      workspace: repository.split('/')[0] || '',
      repository,
      prNumber,
      title: pr.title || `PR #${prNumber}`,
      description: pr.body || '',
      sourceBranch: pr.head?.ref || '',
      destinationBranch: pr.base?.ref || '',
      headCommitSha: pr.head?.sha || '',
      baseCommitSha: pr.base?.sha || undefined,
      state: pr.merged ? 'MERGED' : String(pr.state || 'OPEN').toUpperCase(),
      author: pr.user?.login || 'github-user',
      reviewers: (pr.requested_reviewers || []).map((r: any) => r.login).filter(Boolean),
      approvals,
      commits,
      diffStats,
      changedFiles,
      rawDiff,
      diffTruncated,
      totalDiffBytes,
      existingComments,
      prUrl: pr.html_url || `https://github.com/${repository}/pull/${prNumber}`,
    };
  }

  private static async getGitLabMrContext(
    integration: Integration,
    repository: string,
    prNumber: number,
    maxDiffBytes: number
  ): Promise<BitbucketPrContext> {
    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error('GitLab Personal Access Token is not configured.');
    const config = (integration.config as any) || {};
    const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
    const glHeaders = { 'PRIVATE-TOKEN': token };
    const encodedProj = encodeURIComponent(repository);

    const mrRes = await vcsFetch(`${baseUrl}/api/v4/projects/${encodedProj}/merge_requests/${prNumber}`, {
      headers: glHeaders,
    });
    if (!mrRes.ok) throw new Error(`Failed to fetch GitLab MR !${prNumber} (${mrRes.status})`);
    const mr: any = await mrRes.json();

    const [commitsRes, changesRes, notesRes] = await Promise.all([
      vcsFetch(`${baseUrl}/api/v4/projects/${encodedProj}/merge_requests/${prNumber}/commits`, {
        headers: glHeaders,
      }),
      vcsFetch(`${baseUrl}/api/v4/projects/${encodedProj}/merge_requests/${prNumber}/changes`, {
        headers: glHeaders,
      }),
      vcsFetch(`${baseUrl}/api/v4/projects/${encodedProj}/merge_requests/${prNumber}/notes?per_page=50`, {
        headers: glHeaders,
      }),
    ]);

    const commits: BitbucketCommitInfo[] = commitsRes.ok
      ? ((await commitsRes.json()) as any[]).map((c) => ({
          hash: c.id || '',
          message: c.message || c.title || '',
          author: c.author_name || 'author',
          date: c.created_at || '',
        }))
      : [];

    const changesJson: any = changesRes.ok ? await changesRes.json() : { changes: [] };
    const diffStats: BitbucketDiffStatEntry[] = [];
    let rawDiff = '';
    for (const ch of changesJson.changes || []) {
      const filePath = ch.new_path || ch.old_path || '';
      if (filePath) {
        diffStats.push({
          status: ch.new_file ? 'added' : ch.deleted_file ? 'removed' : 'modified',
          linesAdded: 0,
          linesRemoved: 0,
          filePath,
        });
      }
      rawDiff += `\ndiff --git a/${ch.old_path || filePath} b/${filePath}\n${ch.diff || ''}\n`;
    }

    const totalDiffBytes = Buffer.byteLength(rawDiff, 'utf8');
    const diffTruncated = totalDiffBytes > maxDiffBytes;
    if (diffTruncated) rawDiff = rawDiff.slice(0, maxDiffBytes);

    const existingComments: BitbucketExistingComment[] = notesRes.ok
      ? ((await notesRes.json()) as any[])
          .filter((n) => !n.system)
          .map((n) => ({
            id: n.id,
            author: n.author?.username || 'user',
            body: n.body || '',
            createdOn: n.created_at || '',
            resolved: Boolean(n.resolved),
            resolvedBy: n.resolved_by?.username || null,
          }))
      : [];

    return {
      workspace: repository.split('/')[0] || '',
      repository,
      prNumber,
      title: mr.title || `MR !${prNumber}`,
      description: mr.description || '',
      sourceBranch: mr.source_branch || '',
      destinationBranch: mr.target_branch || '',
      headCommitSha: mr.sha || mr.diff_refs?.head_sha || '',
      baseCommitSha: mr.diff_refs?.base_sha || undefined,
      state: String(mr.state || 'opened').toUpperCase() === 'OPENED' ? 'OPEN' : String(mr.state || '').toUpperCase(),
      author: mr.author?.username || 'gitlab-user',
      reviewers: (mr.reviewers || []).map((r: any) => r.username).filter(Boolean),
      approvals: [],
      commits,
      diffStats,
      changedFiles: diffStats.map((d) => d.filePath),
      rawDiff,
      diffTruncated,
      totalDiffBytes,
      existingComments,
      prUrl: mr.web_url || '',
    };
  }

  public static async listCommentResolutions(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<Array<{ commentId: string; resolved: boolean; resolvedBy: string | null }>> {
    if (integration.provider === 'BITBUCKET') {
      return BitbucketClientService.listCommentResolutions(integration, repository, prNumber);
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) return [];
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const [owner, repo] = repository.split('/');
      if (!owner || !repo) return [];
      const res = await vcsFetch(`${apiBase}/graphql`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
        body: JSON.stringify({
          query: `query($owner:String!, $repo:String!, $number:Int!) {
            repository(owner:$owner, name:$repo) {
              pullRequest(number:$number) {
                reviewThreads(first: 100) {
                  nodes {
                    isResolved
                    resolvedBy { login }
                    comments(first: 30) { nodes { databaseId } }
                  }
                }
              }
            }
          }`,
          variables: { owner, repo, number: prNumber },
        }),
      });
      if (!res.ok) return [];
      const json: any = await res.json().catch(() => null);
      const threads = json?.data?.repository?.pullRequest?.reviewThreads?.nodes || [];
      const rows: Array<{ commentId: string; resolved: boolean; resolvedBy: string | null }> = [];
      for (const thread of threads) {
        for (const comment of thread.comments?.nodes || []) {
          if (comment?.databaseId == null) continue;
          rows.push({
            commentId: String(comment.databaseId),
            resolved: Boolean(thread.isResolved),
            resolvedBy: thread.resolvedBy?.login || null,
          });
        }
      }
      return rows;
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/discussions?per_page=100`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) return [];
      const discussions = (await res.json().catch(() => [])) as any[];
      const rows: Array<{ commentId: string; resolved: boolean; resolvedBy: string | null }> = [];
      for (const discussion of discussions) {
        const resolved = Boolean(discussion.resolved) || (discussion.notes || []).some((note: any) => note.resolved);
        const resolvedBy = (discussion.notes || []).find((note: any) => note.resolved_by)?.resolved_by?.username || null;
        for (const note of discussion.notes || []) {
          if (note?.id == null) continue;
          rows.push({ commentId: String(note.id), resolved, resolvedBy });
        }
        if (discussion.id) {
          rows.push({ commentId: String(discussion.id), resolved, resolvedBy });
        }
      }
      return rows;
    }

    return [];
  }

  public static async resolveReviewComment(
    integration: Integration,
    repository: string,
    prNumber: number,
    commentId: string
  ): Promise<void> {
    if (integration.provider === 'BITBUCKET') {
      await BitbucketClientService.resolvePullRequestComment(integration, repository, prNumber, commentId);
      return;
    }

    const token = revealSecretSafe(integration.apiKey);
    if (!token) throw new Error(`${integration.provider} API token is not configured.`);
    const config = (integration.config as any) || {};

    if (integration.provider === 'GITHUB') {
      const apiBase = (config.baseApiUrl || 'https://api.github.com').replace(/\/$/, '');
      const [owner, repo] = repository.split('/');
      const lookup = await vcsFetch(`${apiBase}/graphql`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
        body: JSON.stringify({
          query: `query($owner:String!, $repo:String!, $number:Int!) {
            repository(owner:$owner, name:$repo) {
              pullRequest(number:$number) {
                reviewThreads(first: 100) {
                  nodes { id comments(first: 30) { nodes { databaseId } } }
                }
              }
            }
          }`,
          variables: { owner, repo, number: prNumber },
        }),
      });
      if (!lookup.ok) throw new Error(`GitHub review thread lookup failed (${lookup.status})`);
      const json: any = await lookup.json();
      const threads = json?.data?.repository?.pullRequest?.reviewThreads?.nodes || [];
      const thread = threads.find((item: any) =>
        (item.comments?.nodes || []).some((comment: any) => String(comment.databaseId) === String(commentId))
      );
      if (!thread?.id) throw new Error('GitHub review thread was not found for this comment.');
      const resolved = await vcsFetch(`${apiBase}/graphql`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Nxt Work Suite-AiReview/1.0',
        },
        body: JSON.stringify({
          query: `mutation($id:ID!) { resolveReviewThread(input:{threadId:$id}) { thread { isResolved } } }`,
          variables: { id: thread.id },
        }),
      });
      if (!resolved.ok) throw new Error(`GitHub review thread resolve failed (${resolved.status})`);
      return;
    }

    if (integration.provider === 'GITLAB') {
      const baseUrl = (config.baseApiUrl || 'https://gitlab.com').replace(/\/$/, '');
      const listRes = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/discussions?per_page=100`,
        { headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!listRes.ok) throw new Error(`GitLab discussion lookup failed (${listRes.status})`);
      const discussions = (await listRes.json().catch(() => [])) as any[];
      const discussion = discussions.find(
        (item) =>
          String(item.id) === String(commentId) ||
          (item.notes || []).some((note: any) => String(note.id) === String(commentId))
      );
      if (!discussion?.id) throw new Error('GitLab discussion was not found for this comment.');
      const res = await vcsFetch(
        `${baseUrl}/api/v4/projects/${encodeURIComponent(repository)}/merge_requests/${prNumber}/discussions/${encodeURIComponent(discussion.id)}?resolved=true`,
        { method: 'PUT', headers: { 'PRIVATE-TOKEN': token } }
      );
      if (!res.ok) throw new Error(`GitLab discussion resolve failed (${res.status})`);
      return;
    }

    throw new Error(`Unsupported VCS provider: ${integration.provider}`);
  }
}
