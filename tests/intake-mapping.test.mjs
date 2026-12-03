import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFieldMapping,
  coerceItemType,
  coercePriority,
  extractPlainText,
  getPath,
} from '../src/modules/intake/connectors/connector.mapping.ts';

const CANONICAL = {
  externalId: 'id',
  externalKey: 'key',
  externalUrl: 'url',
  title: 'title',
  description: 'description',
  itemType: 'type',
  priority: 'priority',
  status: 'status',
  reporterName: 'reporter.name',
  reporterEmail: 'reporter.email',
  labels: 'labels',
  attachments: 'attachments',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
};

test('getPath resolves dot paths and array indexes and tolerates missing branches', () => {
  const obj = { a: { b: [{ c: 'x' }, { c: 'y' }] }, n: null };
  assert.equal(getPath(obj, 'a.b[1].c'), 'y');
  assert.equal(getPath(obj, 'a.missing.c'), undefined);
  assert.equal(getPath(obj, 'n.deep'), undefined);
  assert.equal(getPath(obj, undefined), undefined);
});

test('coercePriority normalizes common vocabularies and honours a value map', () => {
  assert.equal(coercePriority('Highest'), 'URGENT');
  assert.equal(coercePriority('blocker'), 'URGENT');
  assert.equal(coercePriority('High'), 'HIGH');
  assert.equal(coercePriority('minor'), 'LOW');
  assert.equal(coercePriority('normal'), 'MEDIUM');
  assert.equal(coercePriority(undefined), 'MEDIUM');
  assert.equal(coercePriority('S1', { s1: 'critical' }), 'URGENT');
});

test('coerceItemType maps tool-specific types to BUG / FEEDBACK / STORY / TASK', () => {
  assert.equal(coerceItemType('Bug'), 'BUG');
  assert.equal(coerceItemType('Customer Feedback'), 'FEEDBACK');
  assert.equal(coerceItemType('User Story'), 'STORY');
  assert.equal(coerceItemType('Sub-task'), 'TASK');
  assert.equal(coerceItemType(''), 'TASK');
  assert.equal(coerceItemType('weird', undefined, 'OTHER'), 'OTHER');
  assert.equal(coerceItemType('p-bug', { 'p-bug': 'defect' }), 'BUG');
});

test('extractPlainText flattens Atlassian Document Format', () => {
  const adf = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Login fails' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'on Safari' }] },
    ],
  };
  assert.equal(extractPlainText(adf), 'Login fails on Safari');
  assert.equal(extractPlainText('plain'), 'plain');
  assert.equal(extractPlainText(null), null);
});

test('applyFieldMapping maps the canonical push format end to end', () => {
  const item = applyFieldMapping(
    {
      id: 42,
      key: 'FB-42',
      url: 'https://feedback.example.com/42',
      title: 'Checkout button unresponsive',
      description: 'Clicking does nothing',
      type: 'bug',
      priority: 'high',
      status: 'open',
      reporter: { name: 'Dana', email: 'Dana@Example.com' },
      labels: ['checkout', 'web'],
      attachments: [{ name: 'shot.png', url: 'https://cdn.example.com/shot.png' }],
      createdAt: '2026-01-02T10:00:00Z',
      updatedAt: '2026-01-03T10:00:00Z',
    },
    CANONICAL
  );
  assert.ok(item);
  assert.equal(item.externalId, '42');
  assert.equal(item.externalKey, 'FB-42');
  assert.equal(item.itemType, 'BUG');
  assert.equal(item.priority, 'HIGH');
  assert.equal(item.reporterEmail, 'dana@example.com');
  assert.deepEqual(item.labels, ['checkout', 'web']);
  assert.deepEqual(item.attachments, [{ name: 'shot.png', url: 'https://cdn.example.com/shot.png' }]);
  assert.equal(item.sourceUpdatedAt.toISOString(), '2026-01-03T10:00:00.000Z');
});

test('applyFieldMapping skips rows without an id or title', () => {
  assert.equal(applyFieldMapping({ title: 'no id' }, CANONICAL), null);
  assert.equal(applyFieldMapping({ id: 1 }, CANONICAL), null);
  assert.equal(applyFieldMapping({ id: '', title: 'x' }, CANONICAL), null);
});

test('applyFieldMapping supports custom paths, CSV labels, url-only attachments and value maps', () => {
  const item = applyFieldMapping(
    {
      ticket: { ref: 'T-9', subject: 'Slow report' },
      sev: 'S2',
      tags: 'perf, reports',
      files: ['https://x.example.com/a.log'],
    },
    {
      externalId: 'ticket.ref',
      title: 'ticket.subject',
      priority: 'sev',
      labels: 'tags',
      attachments: 'files',
      valueMaps: { priority: { S2: 'high' } },
      defaultItemType: 'FEEDBACK',
    }
  );
  assert.ok(item);
  assert.equal(item.externalId, 'T-9');
  assert.equal(item.priority, 'HIGH');
  assert.equal(item.itemType, 'FEEDBACK');
  assert.deepEqual(item.labels, ['perf', 'reports']);
  assert.deepEqual(item.attachments, [{ name: 'attachment-1', url: 'https://x.example.com/a.log' }]);
});
