import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOpsToolDescription,
  buildOpsToolLabels,
  extractOpsToolAttachments,
  mapOpsToolPriority,
  mapOpsToolTicket,
  mapOpsToolType,
  matchesOpsToolAssignee,
} from '../src/modules/intake/connectors/opstool-mapper.ts';

test('mapOpsToolType maps bug, change, feature, question and fallback', () => {
  assert.equal(mapOpsToolType('bug'), 'BUG');
  assert.equal(mapOpsToolType('change'), 'STORY');
  assert.equal(mapOpsToolType('feature'), 'STORY');
  assert.equal(mapOpsToolType('question'), 'TASK');
  assert.equal(mapOpsToolType('other'), 'TASK');
  assert.equal(mapOpsToolType(null), 'TASK');
});

test('mapOpsToolPriority maps P1-P4 and falls back to severity', () => {
  assert.equal(mapOpsToolPriority('P1', null), 'URGENT');
  assert.equal(mapOpsToolPriority('P2', null), 'HIGH');
  assert.equal(mapOpsToolPriority('P3', null), 'MEDIUM');
  assert.equal(mapOpsToolPriority('P4', null), 'LOW');
  assert.equal(mapOpsToolPriority(null, 'Blocker'), 'URGENT');
  assert.equal(mapOpsToolPriority(null, 'Major'), 'HIGH');
  assert.equal(mapOpsToolPriority(null, 'Minor'), 'MEDIUM');
  assert.equal(mapOpsToolPriority(null, 'Cosmetic'), 'LOW');
  assert.equal(mapOpsToolPriority(null, null), 'MEDIUM');
});

test('buildOpsToolLabels normalizes client code, product name, type and ref without duplicates', () => {
  const labels = buildOpsToolLabels({
    ref: 'DON-0042',
    type: 'bug',
    client: { code: 'DON', name: 'Donnington' },
    product: { name: 'Booking Portal' },
  });
  assert.deepEqual(labels, ['DON', 'Booking-Portal', 'bug', 'DON-0042']);
});

test('buildOpsToolDescription includes structured fields, requirements checklist, environment, links and conversation', () => {
  const desc = buildOpsToolDescription({
    fields: {
      description: 'Booking page times out after 30s.',
      steps_to_reproduce: '1. Open booking\n2. Click confirm',
      error_message: '504 Gateway Timeout',
      requirements: [
        { priority: 'Must', text: 'Respond under 2s' },
        { priority: 'Should', text: 'Show retry button' },
      ],
      done_when: 'Load test passes',
    },
    environment: { browser: 'Chrome 131', os: 'Windows 11' },
    links: [{ relation: 'duplicate of', ref: 'DON-0010', title: 'Slow checkout' }],
    conversation: [
      { author: { name: 'Alice' }, created_at: '2026-12-06T09:30:00Z', body: 'Happens only on mobile.' },
      { author: { name: 'Bob' }, created_at: '2026-12-06T10:00:00Z', is_internal: true, body: 'DB index missing.' },
    ],
  });

  assert.ok(desc.includes('Booking page times out after 30s.'));
  assert.ok(desc.includes('Steps to reproduce:\n1. Open booking'));
  assert.ok(desc.includes('Error message:\n504 Gateway Timeout'));
  assert.ok(desc.includes('- [Must] Respond under 2s'));
  assert.ok(desc.includes('- [Should] Show retry button'));
  assert.ok(desc.includes('- browser: Chrome 131'));
  assert.ok(desc.includes('- duplicate of: DON-0010 — Slow checkout'));
  assert.ok(desc.includes('Alice (2026-12-06T09:30:00Z):\nHappens only on mobile.'));
  assert.ok(desc.includes('Bob [Internal note] (2026-12-06T10:00:00Z):\nDB index missing.'));
});

test('extractOpsToolAttachments maps download_url and skips entries without URL', () => {
  const files = extractOpsToolAttachments({
    attachments: [
      { id: '1', name: 'trace.log', download_url: 'https://opstool.aivarevolution.com/api/v1/tickets/DON-0042/attachments/1' },
      { id: '2', filename: 'empty.txt' },
    ],
  });
  assert.deepEqual(files, [
    { name: 'trace.log', url: 'https://opstool.aivarevolution.com/api/v1/tickets/DON-0042/attachments/1' },
  ]);
});

test('mapOpsToolTicket maps a full ticket payload cleanly', () => {
  const item = mapOpsToolTicket({
    id: 42,
    ref: 'DON-0042',
    type: 'bug',
    title: 'Booking page times out',
    status: 'in_progress',
    status_label: 'In Progress',
    priority: 'P1',
    client: { code: 'DON' },
    product: { name: 'Booking' },
    reporter: { name: 'Jane Doe', email: 'jane@donnington.example' },
    link: 'https://opstool.aivarevolution.com/tickets/DON-0042',
    created_at: '2026-12-01T08:00:00Z',
    updated_at: '2026-12-06T09:30:00Z',
    fields: { description: 'Times out on submit.' },
    attachments: [{ id: '9', name: 'shot.png', download_url: 'https://opstool.aivarevolution.com/api/v1/tickets/DON-0042/attachments/9' }],
  });

  assert.equal(item.externalId, '42');
  assert.equal(item.externalKey, 'DON-0042');
  assert.equal(item.externalUrl, 'https://opstool.aivarevolution.com/tickets/DON-0042');
  assert.equal(item.itemType, 'BUG');
  assert.equal(item.priority, 'URGENT');
  assert.equal(item.rawStatus, 'In Progress');
  assert.equal(item.reporterName, 'Jane Doe');
  assert.equal(item.reporterEmail, 'jane@donnington.example');
  assert.equal(item.attachments.length, 1);
  assert.ok(item.sourceUpdatedAt instanceof Date);
  assert.equal(mapOpsToolTicket({}), null);
});

test('matchesOpsToolAssignee filters by email or name case-insensitively', () => {
  const ticket = { assignees: [{ name: 'Nacho Fernandez', email: 'nacho@aiva.example' }] };
  assert.equal(matchesOpsToolAssignee(ticket, ''), true);
  assert.equal(matchesOpsToolAssignee(ticket, 'nacho@aiva.example'), true);
  assert.equal(matchesOpsToolAssignee(ticket, 'alice@aiva.example, Nacho'), true);
  assert.equal(matchesOpsToolAssignee(ticket, 'bob@aiva.example'), false);
  assert.equal(matchesOpsToolAssignee({ assignees: [] }, 'nacho@aiva.example'), false);
});
