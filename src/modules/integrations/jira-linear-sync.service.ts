import { prisma } from '../../common/prisma';
import { decryptSensitiveValue } from '../../common/crypto';
import { safeFetch } from '../../common/security/ssrf';
import { TaskStatus, Priority } from '@prisma/client';
import { resolveAssigneeUserId } from '../tasks/tasks.service';

interface ExternalIssue {
  provider: 'JIRA' | 'LINEAR';
  issueKey: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: Priority;
  dueAt: Date | null;
  sourceUrl: string | null;
  assigneeName: string | null;
  assigneeEmail: string | null;
}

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

function buildJiraAuthHeader(apiKey: string, apiEmail?: string | null): string {
  if (apiEmail) {
    return `Basic ${Buffer.from(`${apiEmail}:${apiKey}`).toString('base64')}`;
  }
  return `Bearer ${apiKey}`;
}

function mapJiraStatus(name?: string): TaskStatus {
  const s = (name || '').toLowerCase();
  if (['done', 'resolved', 'closed', 'complete'].some((k) => s.includes(k))) return TaskStatus.COMPLETED;
  if (['in progress', 'in review', 'active', 'development'].some((k) => s.includes(k))) return TaskStatus.IN_PROGRESS;
  return TaskStatus.PLANNED;
}

function mapJiraPriority(name?: string): Priority {
  const p = (name || '').toLowerCase();
  if (['highest', 'critical', 'blocker'].some((k) => p.includes(k))) return Priority.URGENT;
  if (p.includes('high')) return Priority.HIGH;
  if (['lowest', 'low', 'trivial'].some((k) => p.includes(k))) return Priority.LOW;
  return Priority.MEDIUM;
}

function extractJiraDescription(desc: any): string | null {
  if (!desc) return null;
  if (typeof desc === 'string') return desc;
  // Extract plain text from Jira Atlassian Document Format (ADF)
  try {
    const texts: string[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.text === 'string') texts.push(node.text);
      if (Array.isArray(node.content)) node.content.forEach(walk);
    };
    walk(desc);
    return texts.join(' ').trim() || null;
  } catch {
    return null;
  }
}

export class JiraLinearSyncService {
  /**
   * Process Jira Cloud webhook (jira:issue_created, jira:issue_updated)
   */
  public static async processJiraWebhook(
    integrationId: string,
    orgId: string,
    payload: any
  ): Promise<{ handled: boolean; message: string; taskId?: string }> {
    const issue = payload.issue;
    if (!issue || !issue.key) {
      return { handled: false, message: 'Invalid Jira webhook payload (no issue key)' };
    }

    const issueKey = issue.key;
    const summary = issue.fields?.summary || `Jira Issue ${issueKey}`;
    const description = extractJiraDescription(issue.fields?.description);
    const leadDeskStatus = mapJiraStatus(issue.fields?.status?.name);
    const leadDeskPriority = mapJiraPriority(issue.fields?.priority?.name);
    const assigneeEmail = issue.fields?.assignee?.emailAddress?.toLowerCase();
    const assigneeName = issue.fields?.assignee?.displayName || null;
    const jiraUrl = issue.self ? issue.self.replace(/\/rest\/api\/.*$/, `/browse/${issueKey}`) : null;
    const dueAt = issue.fields?.duedate ? new Date(issue.fields.duedate) : null;

    return this.upsertExternalTask(integrationId, orgId, {
      provider: 'JIRA',
      issueKey,
      title: summary,
      description,
      status: leadDeskStatus,
      priority: leadDeskPriority,
      dueAt,
      sourceUrl: jiraUrl,
      assigneeName,
      assigneeEmail: assigneeEmail || null,
    });
  }

  /**
   * Process Linear webhook (Issue create, update, remove)
   */
  public static async processLinearWebhook(
    integrationId: string,
    orgId: string,
    payload: any
  ): Promise<{ handled: boolean; message: string; taskId?: string }> {
    const data = payload.data;
    if (!data || !data.identifier) {
      return { handled: false, message: 'Invalid Linear webhook payload (no identifier)' };
    }

    const issueKey = data.identifier;
    const title = data.title || `Linear Issue ${issueKey}`;
    const description = data.description || null;
    const stateType = (data.state?.type || data.state?.name || '').toLowerCase();
    const linearUrl = data.url || `https://linear.app/issue/${issueKey}`;
    const assigneeEmail = data.assignee?.email?.toLowerCase() || null;
    const assigneeName = data.assignee?.name || null;

    let leadDeskStatus: TaskStatus = TaskStatus.PLANNED;
    if (['completed', 'canceled', 'done'].some((s) => stateType.includes(s))) {
      leadDeskStatus = TaskStatus.COMPLETED;
    } else if (['started', 'in_progress', 'in progress'].some((s) => stateType.includes(s))) {
      leadDeskStatus = TaskStatus.IN_PROGRESS;
    }

    let leadDeskPriority: Priority = Priority.MEDIUM;
    if (data.priority === 1) leadDeskPriority = Priority.URGENT;
    else if (data.priority === 2) leadDeskPriority = Priority.HIGH;
    else if (data.priority === 4) leadDeskPriority = Priority.LOW;

    return this.upsertExternalTask(integrationId, orgId, {
      provider: 'LINEAR',
      issueKey,
      title,
      description: description ? String(description) : null,
      status: leadDeskStatus,
      priority: leadDeskPriority,
      dueAt: null,
      sourceUrl: linearUrl,
      assigneeName,
      assigneeEmail,
    });
  }

  // ai_generated_code: issue keys repeat across tenants, so a task is matched only through its own integration
  private static async upsertExternalTask(
    integrationId: string,
    orgId: string,
    issue: ExternalIssue
  ): Promise<{ handled: boolean; message: string; taskId?: string }> {
    const findLinked = () =>
      prisma.task.findUnique({
        where: { integrationId_externalKey: { integrationId, externalKey: issue.issueKey } },
      });

    let task = await findLinked();
    if (!task) {
      const userId = await this.resolveTaskOwner(orgId, issue.assigneeEmail);
      if (!userId) {
        return { handled: false, message: `Could not resolve target user for ${issue.provider} task creation` };
      }
      try {
        const created = await prisma.task.create({
          data: {
            title: issue.title,
            description: issue.description,
            status: issue.status,
            priority: issue.priority,
            dueAt: issue.dueAt,
            completedAt: issue.status === TaskStatus.COMPLETED ? new Date() : null,
            sourceSystem: issue.provider,
            sourceUrl: issue.sourceUrl,
            externalKey: issue.issueKey,
            integrationId,
            assigneeName: issue.assigneeName,
            assigneeEmail: issue.assigneeEmail,
            assigneeUserId: await resolveAssigneeUserId(orgId, issue.assigneeEmail, userId),
            lastSyncedAt: new Date(),
            userId,
            orgId,
          },
        });
        return {
          handled: true,
          message: `Created new Nxt Work Suite task for ${issue.provider} issue ${issue.issueKey}`,
          taskId: created.id,
        };
      } catch (err: any) {
        // A concurrent delivery created the task first; continue as an update
        if (err?.code !== 'P2002') throw err;
        task = await findLinked();
        if (!task) throw err;
      }
    }

    const updated = await prisma.task.update({
      where: { id: task.id },
      data: {
        title: issue.title,
        description: issue.description ?? task.description,
        status: issue.status,
        priority: issue.priority,
        dueAt: issue.dueAt ?? task.dueAt,
        assigneeName: issue.assigneeName ?? task.assigneeName,
        assigneeEmail: issue.assigneeEmail ?? task.assigneeEmail,
        assigneeUserId: await resolveAssigneeUserId(orgId, issue.assigneeEmail ?? task.assigneeEmail, task.userId),
        completedAt: issue.status === TaskStatus.COMPLETED ? task.completedAt || new Date() : null,
        lastSyncedAt: new Date(),
      },
    });
    return {
      handled: true,
      message: `Updated Nxt Work Suite task from ${issue.provider} issue ${issue.issueKey} (Status: ${issue.status})`,
      taskId: updated.id,
    };
  }

  // ai_generated_code: only active members of the integration's organization can receive its tasks
  private static async resolveTaskOwner(orgId: string, assigneeEmail: string | null): Promise<string | null> {
    if (assigneeEmail) {
      const member = await prisma.orgMembership.findFirst({
        where: {
          orgId,
          isActive: true,
          user: { isActive: true, email: { equals: assigneeEmail, mode: 'insensitive' } },
        },
        select: { userId: true },
      });
      if (member) return member.userId;
    }
    const admin = await prisma.orgMembership.findFirst({
      where: { orgId, isActive: true, user: { isActive: true }, role: { in: ['OWNER', 'ORG_ADMIN'] } },
      orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
      select: { userId: true },
    });
    return admin?.userId ?? null;
  }

  /**
   * Active Pull Sync from Jira Cloud / Linear APIs
   */
  public static async pullSync(integrationId: string): Promise<{
    syncedCount: number;
    message: string;
  }> {
    const integration = await prisma.integration.findUnique({ where: { id: integrationId } });
    if (!integration) throw new Error('Integration not found');

    const apiKey = revealSecretSafe(integration.apiKey);
    if (!apiKey) {
      throw new Error(`API token required to sync ${integration.provider}. Configure credentials first.`);
    }

    const config = (integration.config as any) || {};
    let syncedCount = 0;

    if (integration.provider === 'JIRA') {
      const baseUrl = (config.baseApiUrl || '').replace(/\/$/, '');
      if (!baseUrl) {
        throw new Error('Jira Base Site URL is required (e.g. https://company.atlassian.net).');
      }

      const jql = config.jqlFilter || 'statusCategory != Done ORDER BY updated DESC';
      const url = `${baseUrl}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=100&fields=summary,description,status,priority,assignee,duedate`;
      const headers = {
        Authorization: buildJiraAuthHeader(apiKey, config.apiEmail),
        Accept: 'application/json',
      };

      let res = await safeFetch(url, { headers });
      if (res.status === 404 || res.status === 410) {
        const legacyUrl = `${baseUrl}/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=100`;
        res = await safeFetch(legacyUrl, { headers });
      }
      if (!res.ok) {
        throw new Error(`Jira API error (${res.status}) during issue sync`);
      }

      const json: any = await res.json();
      const issues = Array.isArray(json.issues) ? json.issues : [];
      for (const issue of issues) {
        await this.processJiraWebhook(integration.id, integration.orgId, { issue });
        syncedCount++;
      }

      return { syncedCount, message: `Imported/updated ${syncedCount} Jira issue(s).` };
    }

    if (integration.provider === 'LINEAR') {
      const filterArg = config.linearTeamKey
        ? `(first: 100, orderBy: updatedAt, filter: { team: { key: { eq: "${String(config.linearTeamKey).replace(/"/g, '')}" } } })`
        : `(first: 100, orderBy: updatedAt)`;
      const query = `{
        issues${filterArg} {
          nodes {
            identifier
            title
            description
            url
            priority
            state { name type }
            assignee { name email }
          }
        }
      }`;

      const res = await safeFetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: {
          Authorization: apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query }),
      });

      if (!res.ok) {
        throw new Error(`Linear GraphQL API error (${res.status})`);
      }

      const json: any = await res.json();
      if (json.errors?.length) {
        throw new Error(json.errors[0]?.message || 'Linear GraphQL returned errors');
      }

      const nodes = json.data?.issues?.nodes || [];
      for (const node of nodes) {
        await this.processLinearWebhook(integration.id, integration.orgId, { data: node });
        syncedCount++;
      }

      return { syncedCount, message: `Imported/updated ${syncedCount} Linear issue(s).` };
    }

    throw new Error(`Pull sync not supported on provider ${integration.provider}`);
  }

  /**
   * Real Bi-Directional Outbound Sync from Nxt Work Suite Task -> Jira / Linear
   */
  public static async syncTaskToExternal(taskId: string): Promise<{
    synced: boolean;
    remoteUpdated: boolean;
    message: string;
  }> {
    const task = await prisma.task.findUnique({ where: { id: taskId } });
    if (!task || !task.externalKey || !task.sourceSystem) {
      return { synced: false, remoteUpdated: false, message: 'Task is not linked to Jira or Linear' };
    }

    // ai_generated_code: updates go back only through the integration that created the task
    const integration = task.integrationId
      ? await prisma.integration.findFirst({
          where: { id: task.integrationId, orgId: task.orgId ?? undefined, isEnabled: true },
        })
      : null;
    if (!integration || integration.orgId !== task.orgId) {
      return { synced: false, remoteUpdated: false, message: 'Task is not linked to an enabled Jira or Linear integration' };
    }

    const apiKey = revealSecretSafe(integration?.apiKey);
    const config = (integration?.config as any) || {};
    let remoteUpdated = false;
    let detailMessage = `Timestamp updated locally for ${task.externalKey}`;

    if (integration && apiKey && config.bidirectionalSync !== false) {
      if (task.sourceSystem === 'JIRA' && config.baseApiUrl) {
        const baseUrl = String(config.baseApiUrl).replace(/\/$/, '');
        const headers = {
          Authorization: buildJiraAuthHeader(apiKey, config.apiEmail),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };

        const transRes = await safeFetch(
          `${baseUrl}/rest/api/3/issue/${encodeURIComponent(task.externalKey)}/transitions`,
          { headers }
        );
        if (!transRes.ok) {
          throw new Error(`Failed to fetch Jira transitions (${transRes.status})`);
        }
        const transJson: any = await transRes.json();
        const transitions: any[] = transJson.transitions || [];

        const targetMatch = (t: any) => {
          const cat = (t.to?.statusCategory?.key || '').toLowerCase();
          const name = (t.name || t.to?.name || '').toLowerCase();
          if (task.status === TaskStatus.COMPLETED) {
            return cat === 'done' || name.includes('done') || name.includes('complete') || name.includes('resolve');
          }
          if (task.status === TaskStatus.IN_PROGRESS || task.status === TaskStatus.WAITING) {
            return cat === 'indeterminate' || name.includes('progress') || name.includes('review');
          }
          return cat === 'new' || name.includes('to do') || name.includes('open') || name.includes('backlog');
        };

        const matched = transitions.find(targetMatch);
        if (matched) {
          const postRes = await safeFetch(
            `${baseUrl}/rest/api/3/issue/${encodeURIComponent(task.externalKey)}/transitions`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({ transition: { id: matched.id } }),
            }
          );
          if (!postRes.ok) {
            throw new Error(`Jira transition rejected (${postRes.status})`);
          }
          remoteUpdated = true;
          detailMessage = `Transitioned Jira ${task.externalKey} -> "${matched.name}"`;
        }
      } else if (task.sourceSystem === 'LINEAR') {
        const lookupQuery = `query($filter: IssueFilter!) {
          issues(filter: $filter, first: 1) {
            nodes {
              id
              team {
                states { nodes { id name type } }
              }
            }
          }
        }`;
        const parts = task.externalKey.split('-');
        const teamKey = parts.length > 1 ? parts[0] : undefined;
        const issueNumber = parts.length > 1 ? Number(parts[1]) : NaN;

        const filter =
          teamKey && !isNaN(issueNumber)
            ? { team: { key: { eq: teamKey } }, number: { eq: issueNumber } }
            : null;

        if (filter) {
          const lRes = await safeFetch('https://api.linear.app/graphql', {
            method: 'POST',
            headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: lookupQuery, variables: { filter } }),
          });
          const lJson: any = await lRes.json();
          const issueNode = lJson.data?.issues?.nodes?.[0];
          const states: any[] = issueNode?.team?.states?.nodes || [];

          const targetType =
            task.status === TaskStatus.COMPLETED
              ? 'completed'
              : task.status === TaskStatus.IN_PROGRESS || task.status === TaskStatus.WAITING
              ? 'started'
              : 'unstarted';

          const targetState = states.find((s) => (s.type || '').toLowerCase() === targetType);
          if (issueNode && targetState) {
            const mut = `mutation($id: String!, $stateId: String!) {
              issueUpdate(id: $id, input: { stateId: $stateId }) { success }
            }`;
            const uRes = await safeFetch('https://api.linear.app/graphql', {
              method: 'POST',
              headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: mut,
                variables: { id: issueNode.id, stateId: targetState.id },
              }),
            });
            const uJson: any = await uRes.json();
            if (uJson.data?.issueUpdate?.success) {
              remoteUpdated = true;
              detailMessage = `Updated Linear ${task.externalKey} state -> "${targetState.name}"`;
            }
          }
        }
      }
    }

    await prisma.task.update({
      where: { id: task.id },
      data: { lastSyncedAt: new Date() },
    });

    if (integration && remoteUpdated) {
      await prisma.integrationEvent
        .create({
          data: {
            orgId: integration.orgId,
            integrationId: integration.id,
            provider: integration.provider,
            eventType: `outbound.task.${task.status.toLowerCase()}`,
            payload: { externalKey: task.externalKey, status: task.status, message: detailMessage },
            status: 'PROCESSED',
            processedAt: new Date(),
          },
        })
        .catch(() => {});
    }

    return {
      synced: true,
      remoteUpdated,
      message: detailMessage,
    };
  }
}
