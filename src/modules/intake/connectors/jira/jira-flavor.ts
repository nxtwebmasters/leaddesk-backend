// Pure helpers for the Jira Cloud / Data Center differences (no imports so they can be unit tested).

export type JiraFlavor = 'CLOUD' | 'DATA_CENTER';

/** Config override wins; otherwise null so the caller detects it. */
export function flavorOverride(value: unknown): JiraFlavor | null {
  const v = String(value || '').toUpperCase();
  return v === 'CLOUD' || v === 'DATA_CENTER' ? v : null;
}

/** serverInfo.deploymentType is "Cloud" on Jira Cloud and "Server" on Server / Data Center. */
export function flavorFromServerInfo(deploymentType?: string | null): JiraFlavor | null {
  if (!deploymentType) return null;
  return String(deploymentType).toLowerCase() === 'cloud' ? 'CLOUD' : 'DATA_CENTER';
}

/** Fallback when serverInfo is not reachable. */
export function flavorFromBaseUrl(baseUrl: string): JiraFlavor {
  return /\.atlassian\.net(\/|$)/i.test(baseUrl) ? 'CLOUD' : 'DATA_CENTER';
}

export function apiPrefix(flavor: JiraFlavor): string {
  return flavor === 'CLOUD' ? '/rest/api/3' : '/rest/api/2';
}

/** Atlassian Document Format paragraphs, one per non-empty line (Cloud). */
export function textToAdf(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 400);
  return {
    type: 'doc',
    version: 1,
    content: (lines.length ? lines : ['(no description)']).map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line.slice(0, 2000) }],
    })),
  };
}

/** Description / comment / textarea body: ADF on Cloud, plain text on Data Center. */
export function toRichText(flavor: JiraFlavor, text: string): unknown {
  return flavor === 'CLOUD' ? textToAdf(text) : text.replace(/\r\n/g, '\n');
}

/** Reference to a user: accountId on Cloud, username on Data Center. */
export function userRef(flavor: JiraFlavor, id: string): Record<string, string> {
  return flavor === 'CLOUD' ? { accountId: id } : { name: id };
}

/** Identifier of a user search result, by flavor. */
export function userIdOf(flavor: JiraFlavor, user: any): string {
  return String(flavor === 'CLOUD' ? user?.accountId : user?.name || user?.key || '');
}

/** Jira datetime fields need an offset like +0000 and milliseconds. */
export function toJiraDateTime(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace('Z', '+0000');
}
