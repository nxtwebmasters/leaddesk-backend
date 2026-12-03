import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AiProviderHttpError,
  classifyAiError,
  computeBackoffMs,
  parseRetryAfterMs,
} from '../src/common/ai/ai-retry.ts';

test('classifyAiError retries transient HTTP statuses on the same route', () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.equal(classifyAiError(new AiProviderHttpError('GEMINI', status, 'busy')), 'RETRY_SAME', `status ${status}`);
  }
});

test('classifyAiError moves to the next route for client errors', () => {
  for (const status of [400, 401, 403, 404]) {
    assert.equal(classifyAiError(new AiProviderHttpError('OPENAI', status, 'nope')), 'NEXT_ROUTE', `status ${status}`);
  }
});

test('classifyAiError retries timeouts, network failures and malformed output', () => {
  assert.equal(classifyAiError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })), 'RETRY_SAME');
  assert.equal(classifyAiError(new Error('fetch failed')), 'RETRY_SAME');
  assert.equal(classifyAiError(new Error('read ECONNRESET')), 'RETRY_SAME');
  assert.equal(classifyAiError(Object.assign(new Error('bad json'), { name: 'SyntaxError' })), 'RETRY_SAME');
  assert.equal(classifyAiError(Object.assign(new Error('invalid'), { name: 'ZodError' })), 'RETRY_SAME');
});

test('classifyAiError moves to the next route for unknown errors', () => {
  assert.equal(classifyAiError(new Error('AI provider returned null response.')), 'NEXT_ROUTE');
  assert.equal(classifyAiError(null), 'NEXT_ROUTE');
});

test('computeBackoffMs grows exponentially and is capped at 15s plus jitter', () => {
  const noJitter = () => 0;
  assert.equal(computeBackoffMs(1, null, noJitter), 1000);
  assert.equal(computeBackoffMs(2, null, noJitter), 2000);
  assert.equal(computeBackoffMs(3, null, noJitter), 4000);
  assert.equal(computeBackoffMs(10, null, noJitter), 15000);
});

test('computeBackoffMs adds at most 500ms of jitter', () => {
  const maxJitter = () => 0.9999;
  const delay = computeBackoffMs(1, null, maxJitter);
  assert.ok(delay >= 1000 && delay < 1500);
});

test('computeBackoffMs honours Retry-After up to 30s', () => {
  const noJitter = () => 0;
  assert.equal(computeBackoffMs(1, 5000, noJitter), 5000);
  assert.equal(computeBackoffMs(1, 120000, noJitter), 30000);
  // A smaller Retry-After never shortens the exponential backoff
  assert.equal(computeBackoffMs(3, 500, noJitter), 4000);
});

test('parseRetryAfterMs reads delta-seconds and HTTP dates', () => {
  assert.equal(parseRetryAfterMs('7'), 7000);
  assert.equal(parseRetryAfterMs(' 1.5 '), 1500);
  const now = Date.parse('2026-12-03T10:00:00Z');
  assert.equal(parseRetryAfterMs('Thu, 03 Dec 2026 10:00:10 GMT', now), 10000);
  assert.equal(parseRetryAfterMs('Thu, 03 Dec 2026 09:59:00 GMT', now), 0);
});

test('parseRetryAfterMs returns null for missing or invalid values', () => {
  assert.equal(parseRetryAfterMs(null), null);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('soon'), null);
});
