import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendResolutionNote,
  resolutionReasonFor,
  withStatusBlock,
} from '../src/modules/integrations/pr-followup-lifecycle.ts';

const NOW = new Date('2026-12-03T10:30:00Z');

test('resolutionReasonFor closes on merged, closed, archived and reviewed PRs', () => {
  assert.equal(resolutionReasonFor({ status: 'MERGED' }), 'MERGED');
  assert.equal(resolutionReasonFor({ status: 'CLOSED' }), 'CLOSED');
  assert.equal(resolutionReasonFor({ status: 'OPEN', archivedAt: NOW }), 'ARCHIVED');
  assert.equal(resolutionReasonFor({ status: 'OPEN', firstReviewAt: NOW }), 'REVIEWED');
  assert.equal(resolutionReasonFor({ status: 'OPEN', reviewState: 'APPROVED' }), 'REVIEWED');
  assert.equal(resolutionReasonFor({ status: 'OPEN', reviewState: 'CHANGES_REQUESTED' }), 'REVIEWED');
});

test('resolutionReasonFor keeps an open unreviewed PR open', () => {
  assert.equal(resolutionReasonFor({ status: 'OPEN', reviewState: 'PENDING' }), null);
  assert.equal(resolutionReasonFor({ status: 'DRAFT' }), null);
});

test('resolutionReasonFor prefers merged/closed over archived over reviewed', () => {
  assert.equal(resolutionReasonFor({ status: 'MERGED', archivedAt: NOW, firstReviewAt: NOW }), 'MERGED');
  assert.equal(resolutionReasonFor({ status: 'OPEN', archivedAt: NOW, firstReviewAt: NOW }), 'ARCHIVED');
});

test('appendResolutionNote states why the follow-up was closed', () => {
  const note = appendResolutionNote('Original context', 'MERGED', NOW);
  assert.ok(note.startsWith('Original context\n\n[Auto-closed 2026-12-03 10:30 UTC]'));
  assert.ok(note.endsWith('the PR was merged.'));
});

test('withStatusBlock appends once and then replaces in place', () => {
  const pr = { status: 'OPEN', reviewState: 'PENDING', requestedReviewers: ['sara'] };
  const first = withStatusBlock('Base context', pr, null, NOW);
  assert.ok(first.includes('[Latest PR status]\nStatus: OPEN | Review: PENDING | Reviewers: @sara'));

  const second = withStatusBlock(first, { ...pr, requestedReviewers: ['sara', 'omar'] }, null, NOW);
  assert.equal(second.split('[Latest PR status]').length, 2);
  assert.ok(second.includes('Reviewers: @sara, @omar'));
  assert.ok(second.startsWith('Base context'));
});

test('withStatusBlock is stable when nothing changed', () => {
  const pr = { status: 'OPEN', reviewState: null, requestedReviewers: [] };
  const once = withStatusBlock('Base', pr, null, NOW);
  assert.equal(withStatusBlock(once, pr, null, new Date('2026-12-04T00:00:00Z')), once);
});

test('withStatusBlock keeps the last activity line across syncs without new activity', () => {
  const pr = { status: 'OPEN', requestedReviewers: [] };
  const withActivity = withStatusBlock('Base', pr, 'pull_request:synchronize', NOW);
  assert.ok(withActivity.includes('Latest activity: pull_request:synchronize (2026-12-03 10:30 UTC)'));

  const afterSync = withStatusBlock(withActivity, { ...pr, requestedReviewers: ['sara'] }, null, NOW);
  assert.ok(afterSync.includes('Latest activity: pull_request:synchronize (2026-12-03 10:30 UTC)'));
  assert.ok(afterSync.includes('Reviewers: @sara'));
});

test('withStatusBlock preserves text a user wrote after the block', () => {
  const pr = { status: 'OPEN', requestedReviewers: [] };
  const edited = `${withStatusBlock('Base', pr, null, NOW)}\n\nMy own note`;
  const refreshed = withStatusBlock(edited, { ...pr, reviewState: 'PENDING' }, null, NOW);
  assert.ok(refreshed.endsWith('\n\nMy own note'));
});
