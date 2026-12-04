// Pure duplicate detection helpers for Jira (no imports so they can be unit tested).

export interface DuplicateCandidate {
  key: string;
  summary: string;
  status: string | null;
  assignee: string | null;
  url: string | null;
  /** 0..1 similarity between the intake title and the Jira summary. */
  score: number;
  /** True when the Jira issue mentions the intake item's own key (it was probably created from it). */
  strong: boolean;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'not', 'but', 'has', 'have', 'when', 'then',
  'into', 'out', 'its', 'can', 'cant', 'does', 'doesnt', 'unable', 'issue', 'error', 'please', 'fix', 'bug',
]);

export function tokenize(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
}

/** Blend of Jaccard overlap and containment of the smaller token set, in 0..1. */
export function similarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (!ta.size || !tb.size) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  const jaccard = common / (ta.size + tb.size - common);
  const containment = common / Math.min(ta.size, tb.size);
  return Math.round((0.5 * jaccard + 0.5 * containment) * 100) / 100;
}

function jqlText(value: string): string {
  return value.replace(/[^A-Za-z0-9\s_-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function jqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** JQL searching the project for the source key and for the strongest title keywords. */
export function buildDuplicateJql(params: { projectKey: string; title: string; sourceKey?: string | null }): string {
  const clauses: string[] = [];
  const key = params.sourceKey ? jqlText(params.sourceKey) : '';
  if (key) clauses.push(`text ~ "\\"${jqlString(key)}\\""`);

  const unique = Array.from(new Set(tokenize(params.title)));
  const keywords = unique.sort((a, b) => b.length - a.length).slice(0, 5);
  if (keywords.length) clauses.push(`text ~ "${jqlString(keywords.join(' '))}"`);

  const project = `project = "${jqlString(params.projectKey)}"`;
  return clauses.length ? `${project} AND (${clauses.join(' OR ')}) ORDER BY updated DESC` : `${project} ORDER BY updated DESC`;
}

export interface RawJiraIssue {
  key: string;
  summary: string;
  status: string | null;
  assignee: string | null;
  url: string | null;
  /** Plain text of the Jira description, used to find the source key. */
  descriptionText: string | null;
}

/** Ranks Jira issues against an intake item; only plausible matches are returned. */
export function rankDuplicates(
  item: { title: string; key?: string | null },
  issues: RawJiraIssue[],
  opts: { minScore?: number; limit?: number } = {}
): DuplicateCandidate[] {
  const minScore = opts.minScore ?? 0.4;
  const sourceKey = item.key ? item.key.trim().toLowerCase() : '';
  const out: DuplicateCandidate[] = [];

  for (const issue of issues) {
    const haystack = `${issue.summary} ${issue.descriptionText || ''}`.toLowerCase();
    const strong = !!sourceKey && haystack.includes(sourceKey);
    const score = similarity(item.title, issue.summary);
    if (!strong && score < minScore) continue;
    out.push({
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      assignee: issue.assignee,
      url: issue.url,
      score: strong ? Math.max(score, 0.95) : score,
      strong,
    });
  }
  return out.sort((a, b) => Number(b.strong) - Number(a.strong) || b.score - a.score).slice(0, opts.limit ?? 5);
}
