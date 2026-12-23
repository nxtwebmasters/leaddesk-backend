import { Integration } from '@prisma/client';
import { decryptSensitiveValue } from '../../common/crypto';
import { resolveBitbucketBaseUrl } from '../integrations/integrations.types';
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

function buildBitbucketAuth(integration: Integration): {
  baseUrl: string;
  isCloud: boolean;
  headers: Record<string, string>;
} {
  const token = revealSecretSafe(integration.apiKey);
  if (!token) {
    throw new Error('Bitbucket API token / App Password is not configured on this integration.');
  }
  const config = (integration.config as any) || {};
  const { baseUrl, isCloud } = resolveBitbucketBaseUrl(config.baseApiUrl);
  const authHeader = config.apiEmail
    ? `Basic ${Buffer.from(`${config.apiEmail}:${token}`).toString('base64')}`
    : `Bearer ${token}`;

  return {
    baseUrl,
    isCloud,
    headers: {
      Authorization: authHeader,
      Accept: 'application/json',
    },
  };
}

async function bbFetch(url: string, init: RequestInit = {}): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    const cause = err?.cause;
    const detail = [cause?.code, cause?.message].filter(Boolean).join(': ') || err?.message || 'network error';
    throw new Error(`Bitbucket API request failed for ${url} (${detail})`);
  } finally {
    clearTimeout(timeout);
  }
}

async function parseErrorDetail(res: globalThis.Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text);
      return json?.error?.message || json?.errors?.[0]?.message || json?.message || text.slice(0, 300);
    } catch {
      return text.slice(0, 300);
    }
  } catch {
    return `HTTP ${res.status}`;
  }
}

export const splitBitbucketDiffByFile = splitBitbucketDiffByFilePure;

export class BitbucketClientService {
  /**
   * Fetches full Bitbucket Cloud PR metadata, commits, diffstat, bounded diff, and comments.
   */
  public static async getPullRequestContext(
    integration: Integration,
    repository: string,
    prNumber: number,
    maxDiffBytes = 180000
  ): Promise<BitbucketPrContext> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) {
      return this.getServerPullRequestContext(baseUrl, headers, repository, prNumber, maxDiffBytes);
    }

    const prUrlEndpoint = `${baseUrl}/repositories/${repository}/pullrequests/${prNumber}`;
    const prRes = await bbFetch(prUrlEndpoint, { headers });
    if (!prRes.ok) {
      throw new Error(`Failed to fetch Bitbucket PR #${prNumber} (${prRes.status}): ${await parseErrorDetail(prRes)}`);
    }
    const pr: any = await prRes.json();

    const workspace = repository.split('/')[0] || integration.externalOrg || '';
    const sourceBranch = pr.source?.branch?.name || '';
    const destinationBranch = pr.destination?.branch?.name || '';
    const headCommitSha = pr.source?.commit?.hash || '';
    const baseCommitSha = pr.destination?.commit?.hash || undefined;
    const author =
      pr.author?.display_name || pr.author?.nickname || pr.author?.username || 'bitbucket-user';

    const reviewers: string[] = Array.isArray(pr.reviewers)
      ? pr.reviewers.map((r: any) => r.display_name || r.nickname || r.username).filter(Boolean)
      : [];
    const approvals: string[] = Array.isArray(pr.participants)
      ? pr.participants
          .filter((p: any) => p.approved)
          .map((p: any) => p.user?.display_name || p.user?.nickname || p.user?.username)
          .filter(Boolean)
      : [];

    const [commitsRes, diffstatRes, diffRes, commentsRes] = await Promise.all([
      bbFetch(`${prUrlEndpoint}/commits?pagelen=50`, { headers }),
      bbFetch(`${prUrlEndpoint}/diffstat?pagelen=100`, { headers }),
      bbFetch(`${prUrlEndpoint}/diff`, {
        headers: { ...headers, Accept: 'text/plain' },
      }),
      bbFetch(`${prUrlEndpoint}/comments?pagelen=100`, { headers }),
    ]);

    const commits: BitbucketCommitInfo[] = [];
    if (commitsRes.ok) {
      const cJson: any = await commitsRes.json();
      for (const c of cJson.values || []) {
        commits.push({
          hash: c.hash || '',
          message: (c.message || '').trim(),
          author: c.author?.user?.display_name || c.author?.raw || 'unknown',
          date: c.date || '',
        });
      }
    }

    const diffStats: BitbucketDiffStatEntry[] = [];
    if (diffstatRes.ok) {
      const dJson: any = await diffstatRes.json();
      for (const entry of dJson.values || []) {
        const newPath = entry.new?.path;
        const oldPath = entry.old?.path;
        const filePath = newPath || oldPath || '';
        if (filePath) {
          diffStats.push({
            status: entry.status || 'modified',
            linesAdded: Number(entry.lines_added || 0),
            linesRemoved: Number(entry.lines_removed || 0),
            oldPath,
            newPath,
            filePath,
          });
        }
      }
    }

    let rawDiff = '';
    let totalDiffBytes = 0;
    let diffTruncated = false;
    if (diffRes.ok) {
      const fullDiff = await diffRes.text();
      totalDiffBytes = Buffer.byteLength(fullDiff, 'utf8');
      if (totalDiffBytes > maxDiffBytes) {
        // Incremental per-file truncation so every touched file gets representation when possible
        const fileChunks = splitBitbucketDiffByFile(fullDiff);
        const perFileCap = Math.max(2000, Math.floor(maxDiffBytes / Math.max(1, fileChunks.length)));
        const assembled: string[] = [];
        let running = 0;
        for (const fc of fileChunks) {
          if (running >= maxDiffBytes) break;
          const piece =
            fc.diffChunk.length > perFileCap
              ? `${fc.diffChunk.slice(0, perFileCap)}\n... [file diff truncated at ${perFileCap} chars] ...\n`
              : fc.diffChunk;
          assembled.push(piece);
          running += Buffer.byteLength(piece, 'utf8');
        }
        rawDiff = assembled.join('\n');
        diffTruncated = true;
      } else {
        rawDiff = fullDiff;
      }
    }

    const existingComments: BitbucketExistingComment[] = [];
    if (commentsRes.ok) {
      const cmJson: any = await commentsRes.json();
      for (const cm of cmJson.values || []) {
        if (cm.deleted) continue;
        existingComments.push({
          id: cm.id,
          author: cm.user?.display_name || cm.user?.nickname || 'user',
          body: cm.content?.raw || '',
          filePath: cm.inline?.path || null,
          lineNumber: cm.inline?.to || cm.inline?.from || null,
          createdOn: cm.created_on || '',
          resolved: Boolean(cm.resolution),
          resolvedBy: cm.resolution?.user?.display_name || cm.resolution?.user?.nickname || null,
        });
      }
    }

    const changedFiles = Array.from(
      new Set([
        ...diffStats.map((d) => d.filePath),
        ...splitBitbucketDiffByFile(rawDiff).map((c) => c.filePath),
      ])
    ).filter(Boolean);

    return {
      workspace,
      repository,
      prNumber,
      title: pr.title || `PR #${prNumber}`,
      description: pr.description || '',
      sourceBranch,
      destinationBranch,
      headCommitSha,
      baseCommitSha,
      state: String(pr.state || 'OPEN').toUpperCase(),
      author,
      reviewers,
      approvals,
      commits,
      diffStats,
      changedFiles,
      rawDiff,
      diffTruncated,
      totalDiffBytes,
      existingComments,
      prUrl: pr.links?.html?.href || `https://bitbucket.org/${repository}/pull-requests/${prNumber}`,
    };
  }

  private static async getServerPullRequestContext(
    baseUrl: string,
    headers: Record<string, string>,
    repository: string,
    prNumber: number,
    maxDiffBytes: number
  ): Promise<BitbucketPrContext> {
    const [projectKey, repoSlug] = repository.split('/');
    if (!projectKey || !repoSlug) {
      throw new Error(`Bitbucket Server repository must be in "PROJECT/repo" format (got "${repository}")`);
    }
    const prEndpoint = `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}`;
    const prRes = await bbFetch(prEndpoint, { headers });
    if (!prRes.ok) {
      throw new Error(`Bitbucket Server PR fetch failed (${prRes.status}): ${await parseErrorDetail(prRes)}`);
    }
    const pr: any = await prRes.json();
    const diffRes = await bbFetch(`${prEndpoint}/diff`, { headers });
    const diffJson: any = diffRes.ok ? await diffRes.json() : { diffs: [] };

    const changedFiles: string[] = [];
    const diffStats: BitbucketDiffStatEntry[] = [];
    let rawDiff = '';

    for (const d of diffJson.diffs || []) {
      const filePath = d.destination?.toString || d.source?.toString || '';
      if (filePath) {
        changedFiles.push(filePath);
        diffStats.push({ status: 'modified', linesAdded: 0, linesRemoved: 0, filePath });
      }
      rawDiff += `\ndiff --git a/${filePath} b/${filePath}\n`;
      for (const hunk of d.hunks || []) {
        rawDiff += `@@ -${hunk.sourceLine},${hunk.sourceSpan} +${hunk.destinationLine},${hunk.destinationSpan} @@\n`;
        for (const seg of hunk.segments || []) {
          const prefix = seg.type === 'ADDED' ? '+' : seg.type === 'REMOVED' ? '-' : ' ';
          for (const line of seg.lines || []) {
            rawDiff += `${prefix}${line.line || ''}\n`;
          }
        }
      }
    }

    const totalDiffBytes = Buffer.byteLength(rawDiff, 'utf8');
    const diffTruncated = totalDiffBytes > maxDiffBytes;
    if (diffTruncated) {
      rawDiff = rawDiff.slice(0, maxDiffBytes);
    }

    return {
      workspace: projectKey,
      repository,
      prNumber,
      title: pr.title || `PR #${prNumber}`,
      description: pr.description || '',
      sourceBranch: pr.fromRef?.displayId || '',
      destinationBranch: pr.toRef?.displayId || '',
      headCommitSha: pr.fromRef?.latestCommit || '',
      baseCommitSha: pr.toRef?.latestCommit || undefined,
      state: String(pr.state || 'OPEN').toUpperCase(),
      author: pr.author?.user?.displayName || pr.author?.user?.name || 'author',
      reviewers: (pr.reviewers || []).map((r: any) => r.user?.displayName || r.user?.name).filter(Boolean),
      approvals: (pr.reviewers || [])
        .filter((r: any) => r.approved)
        .map((r: any) => r.user?.displayName || r.user?.name)
        .filter(Boolean),
      commits: [],
      diffStats,
      changedFiles,
      rawDiff,
      diffTruncated,
      totalDiffBytes,
      existingComments: [],
      prUrl: pr.links?.self?.[0]?.href || '',
    };
  }

  /**
   * Fetches lightweight PR state & head SHA for stale-version verification before publishing.
   */
  public static async getPullRequestHeadState(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ state: string; headCommitSha: string; title: string }> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) {
      const [projectKey, repoSlug] = repository.split('/');
      const res = await bbFetch(
        `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}`,
        { headers }
      );
      if (!res.ok) throw new Error(`Bitbucket Server PR check failed (${res.status}): ${await parseErrorDetail(res)}`);
      const pr: any = await res.json();
      return {
        state: String(pr.state || 'OPEN').toUpperCase(),
        headCommitSha: pr.fromRef?.latestCommit || '',
        title: pr.title || '',
      };
    }

    const res = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}`, { headers });
    if (!res.ok) throw new Error(`Bitbucket PR check failed (${res.status}): ${await parseErrorDetail(res)}`);
    const pr: any = await res.json();
    return {
      state: String(pr.state || 'OPEN').toUpperCase(),
      headCommitSha: pr.source?.commit?.hash || '',
      title: pr.title || '',
    };
  }

  /**
   * Lists commits reachable from `includeRef` but not from `excludeRef` (newest first, capped by limit).
   * Cloud: commits?include&exclude. Server/DC: commits?until&since.
   */
  public static async listCommitsBetween(
    integration: Integration,
    repository: string,
    includeRef: string,
    excludeRef: string,
    limit = 20
  ): Promise<Array<{ sha: string; message: string; author: string }>> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (isCloud) {
      const res = await bbFetch(
        `${baseUrl}/repositories/${repository}/commits?include=${encodeURIComponent(includeRef)}&exclude=${encodeURIComponent(excludeRef)}&pagelen=${limit}`,
        { headers }
      );
      if (!res.ok) throw new Error(`Bitbucket commit compare failed (${res.status}): ${await parseErrorDetail(res)}`);
      const json: any = await res.json();
      return (json.values || []).map((c: any) => ({
        sha: c.hash || '',
        message: String(c.message || '').trim(),
        author: c.author?.user?.display_name || c.author?.raw || '',
      }));
    }

    const [projectKey, repoSlug] = repository.split('/');
    const res = await bbFetch(
      `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/commits?until=${encodeURIComponent(includeRef)}&since=${encodeURIComponent(excludeRef)}&limit=${limit}`,
      { headers }
    );
    if (!res.ok) throw new Error(`Bitbucket Server commit compare failed (${res.status}): ${await parseErrorDetail(res)}`);
    const json: any = await res.json();
    return (json.values || []).map((c: any) => ({
      sha: c.id || '',
      message: String(c.message || '').trim(),
      author: c.author?.displayName || c.author?.name || '',
    }));
  }

  /**
   * Branch freshness for merge gating. behindBy = commits on the destination missing from the source branch.
   * hasConflicts is null when the provider cannot answer (Bitbucket Cloud has no conflict flag).
   */
  public static async getBranchFreshness(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ behindBy: number | null; hasConflicts: boolean | null }> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);

    if (isCloud) {
      const res = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}`, { headers });
      if (!res.ok) throw new Error(`Bitbucket PR check failed (${res.status}): ${await parseErrorDetail(res)}`);
      const pr: any = await res.json();
      const srcSha = pr.source?.commit?.hash;
      const dstSha = pr.destination?.commit?.hash;
      if (!srcSha || !dstSha) return { behindBy: null, hasConflicts: null };
      const behind = await this.listCommitsBetween(integration, repository, dstSha, srcSha, 100);
      return { behindBy: behind.length, hasConflicts: null };
    }

    const [projectKey, repoSlug] = repository.split('/');
    const prUrl = `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}`;
    const [prRes, mergeRes] = await Promise.all([
      bbFetch(prUrl, { headers }),
      bbFetch(`${prUrl}/merge`, { headers }),
    ]);
    if (!prRes.ok) throw new Error(`Bitbucket Server PR check failed (${prRes.status}): ${await parseErrorDetail(prRes)}`);
    const pr: any = await prRes.json();
    const srcSha = pr.fromRef?.latestCommit;
    const dstSha = pr.toRef?.latestCommit;
    let behindBy: number | null = null;
    if (srcSha && dstSha) {
      behindBy = (await this.listCommitsBetween(integration, repository, dstSha, srcSha, 100)).length;
    }
    let hasConflicts: boolean | null = null;
    if (mergeRes.ok) {
      const m: any = await mergeRes.json();
      hasConflicts = typeof m.conflicted === 'boolean' ? m.conflicted : null;
    }
    return { behindBy, hasConflicts };
  }

  /**
   * Fetches source file content at a specific commit from Bitbucket repository.
   */
  public static async getRepositoryFile(
    integration: Integration,
    repository: string,
    commitSha: string,
    filePath: string,
    maxChars = 12000
  ): Promise<{ content: string; truncated: boolean } | null> {
    if (!commitSha || !filePath) return null;
    const cleanPath = filePath.replace(/^\/+/, '');
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);

    if (!isCloud) {
      const [projectKey, repoSlug] = repository.split('/');
      const url = `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/raw/${cleanPath}?at=${encodeURIComponent(commitSha)}`;
      const res = await bbFetch(url, { headers: { ...headers, Accept: 'text/plain' } });
      if (!res.ok) return null;
      const text = await res.text();
      return { content: text.slice(0, maxChars), truncated: text.length > maxChars };
    }

    const encodedPath = cleanPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const url = `${baseUrl}/repositories/${repository}/src/${encodeURIComponent(commitSha)}/${encodedPath}`;
    const res = await bbFetch(url, { headers: { ...headers, Accept: 'text/plain' } });
    if (!res.ok) return null;
    const text = await res.text();
    return { content: text.slice(0, maxChars), truncated: text.length > maxChars };
  }

  /**
   * Lists directory entries in Bitbucket Cloud repository at a given commit.
   */
  public static async listDirectory(
    integration: Integration,
    repository: string,
    commitSha: string,
    dirPath = ''
  ): Promise<string[]> {
    if (!commitSha) return [];
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) return [];

    const cleanDir = dirPath.replace(/^\/+|\/+$/g, '');
    const encodedDir = cleanDir ? `${cleanDir.split('/').map(encodeURIComponent).join('/')}/` : '';
    const url = `${baseUrl}/repositories/${repository}/src/${encodeURIComponent(commitSha)}/${encodedDir}?pagelen=50`;
    const res = await bbFetch(url, { headers });
    if (!res.ok) return [];
    const json: any = await res.json();
    return (json.values || []).map((v: any) => String(v.path || '')).filter(Boolean);
  }

  /**
   * Publishes a general or inline PR comment to Bitbucket.
   * Must ONLY be called after explicit human confirmation.
   */
  public static async postPullRequestComment(
    integration: Integration,
    repository: string,
    prNumber: number,
    params: { body: string; filePath?: string | null; lineNumber?: number | null }
  ): Promise<{ id: string; raw: any }> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };

    if (!isCloud) {
      const [projectKey, repoSlug] = repository.split('/');
      const payload: any = { text: params.body };
      if (params.filePath && params.lineNumber) {
        payload.anchor = {
          path: params.filePath,
          line: params.lineNumber,
          lineType: 'ADDED',
          fileType: 'TO',
        };
      }
      const res = await bbFetch(
        `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}/comments`,
        { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }
      );
      if (!res.ok) {
        throw new Error(`Bitbucket Server comment failed (${res.status}): ${await parseErrorDetail(res)}`);
      }
      const data: any = await res.json();
      return { id: String(data.id || ''), raw: data };
    }

    const payload: any = {
      content: { raw: params.body },
    };
    if (params.filePath) {
      payload.inline = {
        path: params.filePath,
        ...(params.lineNumber ? { to: params.lineNumber } : {}),
      };
    }

    const res = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/comments`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(payload),
    });

    // If Bitbucket rejects inline line anchor (e.g., line outside diff hunk), retry as file-level or general comment with file reference
    if (!res.ok && params.filePath && params.lineNumber && res.status === 400) {
      const fallbackRes = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/comments`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          content: { raw: `**\`${params.filePath}:${params.lineNumber}\`**\n\n${params.body}` },
        }),
      });
      if (fallbackRes.ok) {
        const fbData: any = await fallbackRes.json();
        return { id: String(fbData.id || ''), raw: fbData };
      }
    }

    if (!res.ok) {
      throw new Error(`Bitbucket comment publish failed (${res.status}): ${await parseErrorDetail(res)}`);
    }
    const data: any = await res.json();
    return { id: String(data.id || ''), raw: data };
  }

  /**
   * Submits human-approved APPROVE status to Bitbucket PR.
   */
  public static async approvePullRequest(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<any> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    const url = isCloud
      ? `${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/approve`
      : `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(repository.split('/')[0])}/repos/${encodeURIComponent(repository.split('/')[1])}/pull-requests/${prNumber}/approve`;

    const res = await bbFetch(url, { method: 'POST', headers });
    if (!res.ok) {
      throw new Error(`Bitbucket approve failed (${res.status}): ${await parseErrorDetail(res)}`);
    }
    return res.json().catch(() => ({ approved: true }));
  }

  /**
   * Submits human-approved REQUEST_CHANGES status to Bitbucket PR.
   */
  public static async requestChangesPullRequest(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<any> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) {
      const [projectKey, repoSlug] = repository.split('/');
      const res = await bbFetch(
        `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}/participants`,
        {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'NEEDS_WORK' }),
        }
      );
      if (!res.ok) {
        throw new Error(`Bitbucket Server request-changes failed (${res.status}): ${await parseErrorDetail(res)}`);
      }
      return res.json().catch(() => ({ status: 'NEEDS_WORK' }));
    }

    const url = `${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/request-changes`;
    const res = await bbFetch(url, { method: 'POST', headers });
    if (!res.ok) {
      throw new Error(
        `Bitbucket request-changes failed (${res.status}): ${await parseErrorDetail(res)}`
      );
    }
    return res.json().catch(() => ({ state: 'changes_requested' }));
  }

  /**
   * ai_generated_code: checks whether any reviewer currently has "changes requested" on the PR
   * (Cloud: participant state 'changes_requested'; Server/DC: reviewer status 'NEEDS_WORK').
   */
  public static async getChangesRequestedState(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<{ changesRequested: boolean; by: string[] }> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) {
      const [projectKey, repoSlug] = repository.split('/');
      const res = await bbFetch(
        `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}`,
        { headers }
      );
      if (!res.ok) throw new Error(`Bitbucket Server PR check failed (${res.status}): ${await parseErrorDetail(res)}`);
      const pr: any = await res.json();
      const by = (pr.reviewers || [])
        .filter((r: any) => r.status === 'NEEDS_WORK')
        .map((r: any) => r.user?.displayName || r.user?.name)
        .filter(Boolean);
      return { changesRequested: by.length > 0, by };
    }

    const res = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}`, { headers });
    if (!res.ok) throw new Error(`Bitbucket PR check failed (${res.status}): ${await parseErrorDetail(res)}`);
    const pr: any = await res.json();
    const by = (pr.participants || [])
      .filter((p: any) => p.state === 'changes_requested')
      .map((p: any) => p.user?.display_name || p.user?.nickname)
      .filter(Boolean);
    return { changesRequested: by.length > 0, by };
  }

  /**
   * ai_generated_code: merges the PR using the lead-selected strategy; optionally deletes the source branch.
   * Cloud may answer 202 (async merge) which is reported as pending. Server/DC branch deletion is best-effort.
   */
  public static async mergePullRequest(
    integration: Integration,
    repository: string,
    prNumber: number,
    opts: { strategy: MergeStrategyType; deleteSourceBranch: boolean }
  ): Promise<PullRequestMergeResult> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };

    if (isCloud) {
      const res = await bbFetch(`${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/merge`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          type: 'pullrequest',
          merge_strategy: opts.strategy === 'SQUASH' ? 'squash' : 'merge_commit',
          close_source_branch: opts.deleteSourceBranch,
        }),
      });
      if (res.status === 202) return { merged: false, pending: true };
      if (!res.ok) throw new Error(`Bitbucket merge failed (${res.status}): ${await parseErrorDetail(res)}`);
      const data: any = await res.json().catch(() => ({}));
      return {
        merged: String(data.state || 'MERGED').toUpperCase() === 'MERGED',
        mergeCommitSha: data.merge_commit?.hash || null,
        branchDeleted: opts.deleteSourceBranch ? true : null,
      };
    }

    // Bitbucket Server / Data Center: merge requires the current PR version for optimistic locking
    const [projectKey, repoSlug] = repository.split('/');
    const prBase = `${baseUrl}/rest/api/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/pull-requests/${prNumber}`;
    const prRes = await bbFetch(prBase, { headers });
    if (!prRes.ok) throw new Error(`Bitbucket Server PR check failed (${prRes.status}): ${await parseErrorDetail(prRes)}`);
    const pr: any = await prRes.json();

    const mergeRes = await bbFetch(`${prBase}/merge?version=${encodeURIComponent(String(pr.version ?? 0))}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ strategyId: opts.strategy === 'SQUASH' ? 'squash' : 'no-ff' }),
    });
    if (!mergeRes.ok) {
      throw new Error(`Bitbucket Server merge failed (${mergeRes.status}): ${await parseErrorDetail(mergeRes)}`);
    }
    const merged: any = await mergeRes.json().catch(() => ({}));

    let branchDeleted: boolean | null = null;
    let branchDeleteError: string | null = null;
    const sourceBranch = pr.fromRef?.id as string | undefined;
    const sameRepo = pr.fromRef?.repository?.id === pr.toRef?.repository?.id;
    if (opts.deleteSourceBranch && sourceBranch && sameRepo) {
      const delRes = await bbFetch(
        `${baseUrl}/rest/branch-utils/1.0/projects/${encodeURIComponent(projectKey)}/repos/${encodeURIComponent(repoSlug)}/branches`,
        { method: 'DELETE', headers: jsonHeaders, body: JSON.stringify({ name: sourceBranch, dryRun: false }) }
      );
      branchDeleted = delRes.ok;
      if (!delRes.ok) branchDeleteError = `HTTP ${delRes.status}: ${await parseErrorDetail(delRes)}`;
    }

    return {
      merged: String(merged.state || 'MERGED').toUpperCase() === 'MERGED',
      mergeCommitSha: merged.properties?.mergeCommit?.id || null,
      branchDeleted,
      branchDeleteError,
    };
  }

  public static async listCommentResolutions(
    integration: Integration,
    repository: string,
    prNumber: number
  ): Promise<Array<{ commentId: string; resolved: boolean; resolvedBy: string | null }>> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) return [];
    const res = await bbFetch(
      `${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/comments?pagelen=100`,
      { headers }
    );
    if (!res.ok) return [];
    const json: any = await res.json();
    return (json.values || [])
      .filter((cm: any) => !cm.deleted)
      .map((cm: any) => ({
        commentId: String(cm.id),
        resolved: Boolean(cm.resolution),
        resolvedBy: cm.resolution?.user?.display_name || cm.resolution?.user?.nickname || null,
      }));
  }

  public static async resolvePullRequestComment(
    integration: Integration,
    repository: string,
    prNumber: number,
    commentId: string
  ): Promise<void> {
    const { baseUrl, isCloud, headers } = buildBitbucketAuth(integration);
    if (!isCloud) {
      throw new Error('Resolving Bitbucket Server review comments is not supported.');
    }
    const res = await bbFetch(
      `${baseUrl}/repositories/${repository}/pullrequests/${prNumber}/comments/${encodeURIComponent(commentId)}/resolve`,
      { method: 'POST', headers }
    );
    if (!res.ok) {
      throw new Error(`Bitbucket comment resolve failed (${res.status}): ${await parseErrorDetail(res)}`);
    }
  }
}
