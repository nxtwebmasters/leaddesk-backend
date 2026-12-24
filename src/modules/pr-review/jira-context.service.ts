import { safeFetch } from '../../common/security/ssrf';
import { prisma } from '../../common/prisma';
import { decryptSensitiveValue } from '../../common/crypto';
import {
  adfToPlainTextPure,
  extractAcceptanceCriteriaPure,
  extractJiraKeysPure,
} from './pr-review-utils';
import { JiraIssueContext } from './pr-review.types';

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

export const extractJiraKeys = extractJiraKeysPure;
export const adfToPlainText = adfToPlainTextPure;
export const extractAcceptanceCriteria = extractAcceptanceCriteriaPure;

export class JiraContextService {
  /**
   * Fetches full Jira issue context (description, AC, subtasks, parent, linked issues, comments, attachments)
   * using the organization's existing active Jira integration.
   */
  public static async fetchJiraIssues(
    orgId: string,
    issueKeys: string[]
  ): Promise<{ issues: JiraIssueContext[]; warnings: string[] }> {
    if (!issueKeys.length) {
      return { issues: [], warnings: [] };
    }

    const jiraIntegration = await prisma.integration.findFirst({
      where: { orgId, provider: 'JIRA', isEnabled: true },
    });

    if (!jiraIntegration) {
      return {
        issues: [],
        warnings: [
          `Detected Jira key(s) (${issueKeys.join(', ')}), but no active Jira integration is configured for this organization.`,
        ],
      };
    }

    const apiKey = revealSecretSafe(jiraIntegration.apiKey);
    const config = (jiraIntegration.config as any) || {};
    const baseUrl = String(config.baseApiUrl || '').trim().replace(/\/$/, '');

    if (!apiKey || !baseUrl) {
      return {
        issues: [],
        warnings: ['Jira integration is missing Base URL or API Token.'],
      };
    }

    const authHeader = config.apiEmail
      ? `Basic ${Buffer.from(`${config.apiEmail}:${apiKey}`).toString('base64')}`
      : `Bearer ${apiKey}`;

    const headers = {
      Authorization: authHeader,
      Accept: 'application/json',
    };

    const issues: JiraIssueContext[] = [];
    const warnings: string[] = [];

    for (const key of issueKeys.slice(0, 5)) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const url = `${baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}?expand=renderedFields`;
        const res = await safeFetch(url, { headers, signal: controller.signal }).finally(() =>
          clearTimeout(timer)
        );

        if (!res.ok) {
          warnings.push(`Unable to fetch Jira issue ${key} (HTTP ${res.status}).`);
          continue;
        }

        const data: any = await res.json();
        const fields = data.fields || {};
        const description = adfToPlainText(fields.description) || '';
        const acceptanceCriteria = extractAcceptanceCriteria(description);

        const subtasks = Array.isArray(fields.subtasks)
          ? fields.subtasks.map((s: any) => ({
              key: s.key || '',
              summary: s.fields?.summary || '',
              status: s.fields?.status?.name || '',
            }))
          : [];

        const linkedIssues = Array.isArray(fields.issuelinks)
          ? fields.issuelinks
              .map((l: any) => {
                const target = l.outwardIssue || l.inwardIssue;
                const relation = l.outwardIssue
                  ? l.type?.outward || 'relates to'
                  : l.type?.inward || 'is related to';
                if (!target) return null;
                return {
                  key: target.key || '',
                  relation,
                  summary: target.fields?.summary || '',
                  status: target.fields?.status?.name || '',
                };
              })
              .filter(Boolean)
          : [];

        const rawComments = Array.isArray(fields.comment?.comments) ? fields.comment.comments : [];
        const comments = rawComments.slice(-10).map((c: any) => ({
          author: c.author?.displayName || 'jira-user',
          body: adfToPlainText(c.body),
          created: c.created || '',
        }));

        const attachments = Array.isArray(fields.attachment)
          ? fields.attachment.slice(0, 10).map((a: any) => ({
              filename: a.filename || 'attachment',
              mimeType: a.mimeType || 'application/octet-stream',
              size: Number(a.size || 0),
            }))
          : [];

        issues.push({
          key: data.key || key,
          issueType: fields.issuetype?.name || 'Story',
          summary: fields.summary || '',
          description,
          acceptanceCriteria,
          status: fields.status?.name || '',
          priority: fields.priority?.name || '',
          labels: Array.isArray(fields.labels) ? fields.labels : [],
          parentKey: fields.parent?.key,
          parentSummary: fields.parent?.fields?.summary,
          subtasks,
          linkedIssues,
          comments,
          attachments,
          browseUrl: `${baseUrl}/browse/${encodeURIComponent(data.key || key)}`,
        });
      } catch (err: any) {
        warnings.push(`Jira fetch error for ${key}: ${err?.message || 'unknown error'}`);
      }
    }

    return { issues, warnings };
  }
}
