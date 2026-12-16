// Pure helpers for the PR review SLA follow-up lifecycle (no imports so they can be unit tested).

export type PrResolutionReason = 'REVIEWED' | 'MERGED' | 'CLOSED' | 'ARCHIVED';

export interface PrLifecycleSnapshot {
  status: string;
  reviewState?: string | null;
  firstReviewAt?: Date | null;
  archivedAt?: Date | null;
  requestedReviewers?: string[] | null;
}

export const RESOLUTION_TEXT: Record<PrResolutionReason, string> = {
  REVIEWED: 'the PR received a review',
  MERGED: 'the PR was merged',
  CLOSED: 'the PR was closed or declined',
  ARCHIVED: 'the PR was archived in Nxt Work Suite',
};

export const STATUS_BLOCK_MARKER = '[Latest PR status]';

// Matches the block this module writes: marker line, status line, optional activity line.
const STATUS_BLOCK_PATTERN = /\n\n\[Latest PR status\]\nStatus:[^\n]*(?:\nLatest activity:[^\n]*)?/;
const ACTIVITY_LINE_PATTERN = /\nLatest activity:[^\n]*/;

/** Why a PR no longer needs chasing, or null while it is still open and unreviewed. */
export function resolutionReasonFor(pr: PrLifecycleSnapshot): PrResolutionReason | null {
  if (pr.status === 'MERGED') return 'MERGED';
  if (pr.status === 'CLOSED') return 'CLOSED';
  if (pr.archivedAt) return 'ARCHIVED';
  if (pr.firstReviewAt || pr.reviewState === 'APPROVED' || pr.reviewState === 'CHANGES_REQUESTED') {
    return 'REVIEWED';
  }
  return null;
}

function formatStamp(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Appends the auto-close note, matching the manual "[Resolution Note ...]" convention. */
export function appendResolutionNote(
  context: string | null | undefined,
  reason: PrResolutionReason,
  now: Date
): string {
  return `${context || ''}\n\n[Auto-closed ${formatStamp(now)}]: ${RESOLUTION_TEXT[reason]}.`;
}

/**
 * Writes (or replaces) the "Latest PR status" block in a follow-up context. The activity line is
 * kept from the previous block when no new activity is supplied, so periodic syncs don't erase it.
 */
export function withStatusBlock(
  context: string | null | undefined,
  pr: PrLifecycleSnapshot,
  activity: string | null | undefined,
  now: Date
): string {
  const base = context || '';
  const existing = STATUS_BLOCK_PATTERN.exec(base);
  const previousActivity = existing ? ACTIVITY_LINE_PATTERN.exec(existing[0])?.[0] || '' : '';

  const reviewers = (pr.requestedReviewers || []).map((r) => `@${r}`).join(', ') || 'none requested';
  const statusLine = `Status: ${pr.status} | Review: ${pr.reviewState || 'PENDING'} | Reviewers: ${reviewers}`;
  const activityLine = activity ? `\nLatest activity: ${activity} (${formatStamp(now)})` : previousActivity;
  const block = `\n\n${STATUS_BLOCK_MARKER}\n${statusLine}${activityLine}`;

  return existing ? base.replace(STATUS_BLOCK_PATTERN, () => block) : `${base}${block}`;
}
