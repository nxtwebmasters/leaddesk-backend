export type FollowUpOutcome = 'FIXED' | 'STILL_OPEN' | 'REOPENED';

export interface PublishedFollowUpComment {
  id: string;
  findingId?: string | null;
  filePath?: string | null;
  lineNumber?: number | null;
  body: string;
  providerResolved: boolean;
  providerResolvedBy?: string | null;
}

export interface FollowUpFindingRef {
  id: string;
  fingerprint: string;
  category: string;
  title: string;
  filePath?: string | null;
  status: string;
  severity: string;
  evidence: string;
}

export function normalizeFollowUpFile(filePath?: string | null): string {
  return (filePath || '').toLowerCase().replace(/^\.?\//, '').trim();
}

/**
 * Match a newly detected finding to a published finding when the agent rephrased the title.
 * Returns the published finding only when exactly one same-file, same-category candidate exists.
 */
export function matchPublishedFindingByLocation<T extends FollowUpFindingRef>(
  candidate: { category: string; filePath?: string | null; fingerprint: string },
  publishedFindings: T[],
  alreadyMatchedIds: Set<string>
): T | null {
  const file = normalizeFollowUpFile(candidate.filePath);
  const category = (candidate.category || 'general').toLowerCase().trim();
  const matches = publishedFindings.filter((finding) => {
    if (alreadyMatchedIds.has(finding.id)) return false;
    if (finding.fingerprint === candidate.fingerprint) return false;
    return (
      normalizeFollowUpFile(finding.filePath) === file &&
      (finding.category || 'general').toLowerCase().trim() === category
    );
  });
  return matches.length === 1 ? matches[0] : null;
}

export function outcomeForFindingStatus(status: string, rediscovered: boolean): FollowUpOutcome {
  if (status === 'RESOLVED') return 'FIXED';
  if (status === 'REOPENED' || rediscovered) return status === 'REOPENED' ? 'REOPENED' : 'STILL_OPEN';
  return 'STILL_OPEN';
}

export function summarizeFollowUpRows(
  rows: Array<{ providerResolved: boolean; outcome: FollowUpOutcome | 'PENDING' }>,
  newFindings: number,
  headCommitSha?: string | null
) {
  return {
    headCommitSha: headCommitSha || null,
    published: rows.length,
    claimedResolved: rows.filter((row) => row.providerResolved).length,
    verifiedFixed: rows.filter((row) => row.outcome === 'FIXED').length,
    stillOpen: rows.filter((row) => row.outcome === 'STILL_OPEN' || row.outcome === 'PENDING').length,
    reopened: rows.filter((row) => row.outcome === 'REOPENED').length,
    newFindings,
    rows,
  };
}

export function buildPublishedFollowUpSummary(
  comments: PublishedFollowUpComment[],
  findings: FollowUpFindingRef[],
  incrementalCommits: Array<{ hash: string; message: string; author?: string }>
): string {
  if (!comments.length) return '';
  const findingById = new Map(findings.map((finding) => [finding.id, finding]));
  const commitLines = incrementalCommits.length
    ? incrementalCommits
        .slice(0, 8)
        .map((commit) => `- ${commit.hash.slice(0, 8)} ${commit.author || 'unknown'}: ${commit.message.split('\n')[0].slice(0, 120)}`)
        .join('\n')
    : '- No incremental commit list was available.';

  const commentLines = comments.map((comment, index) => {
    const finding = comment.findingId ? findingById.get(comment.findingId) : undefined;
    const location = comment.filePath
      ? `${comment.filePath}${comment.lineNumber ? `:${comment.lineNumber}` : ''}`
      : 'general';
    const claim = comment.providerResolved
      ? `developer marked resolved${comment.providerResolvedBy ? ` by ${comment.providerResolvedBy}` : ''}`
      : 'not marked resolved';
    return [
      `${index + 1}. [${finding?.severity || 'COMMENT'}] ${finding?.title || 'Published review comment'}`,
      `   Location: ${location}`,
      `   Finding status: ${finding?.status || 'UNLINKED'}`,
      `   Developer claim: ${claim}. A resolved thread is not proof the code is fixed.`,
      `   Comment: ${comment.body.replace(/\s+/g, ' ').slice(0, 400)}`,
    ].join('\n');
  });

  return [
    'FOLLOW-UP REVIEW: verify every previously published review comment against the current head.',
    'Do not treat a developer Resolve click as a fix. Report whether each item is fixed, still open, or reopened.',
    'New commits since the previous review:',
    commitLines,
    'Published comments to re-check:',
    commentLines.join('\n'),
  ].join('\n');
}
