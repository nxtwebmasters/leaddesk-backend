import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateModelCostUsd, modelMatchesProvider, routeFitsContext, UNKNOWN_MODEL_PRICING } from '../src/common/ai/ai-model-catalog.ts';
test('estimateModelCostUsd uses the per-model price table', () => {
  // gpt-4o-mini: $0.15 in / $0.60 out per 1M tokens
  assert.equal(estimateModelCostUsd('gpt-4o-mini', 1_000_000, 1_000_000), 0.75);
  // claude-sonnet-4: $3 in / $15 out per 1M tokens
  assert.equal(estimateModelCostUsd('claude-sonnet-4-20250514', 100_000, 10_000), 0.45);
});

test('estimateModelCostUsd prices unknown models conservatively', () => {
  const expected = estimateModelCostUsd('some-unknown-model', 1_000_000, 0);
  assert.equal(expected, UNKNOWN_MODEL_PRICING.inPer1M);
  assert.ok(expected > estimateModelCostUsd('llama-3.1-8b-instant', 1_000_000, 0));
});

test('modelMatchesProvider checks catalog models exactly and known naming conventions', () => {
  assert.equal(modelMatchesProvider('OPENAI', 'gpt-4o-mini'), true);
  assert.equal(modelMatchesProvider('ANTHROPIC', 'gpt-4o-mini'), false);
  assert.equal(modelMatchesProvider('GEMINI', 'gemini-3.5-flash'), true);
  assert.equal(modelMatchesProvider('GEMINI', 'claude-sonnet-4-20250514'), false);
  assert.equal(modelMatchesProvider('ANTHROPIC', 'claude-opus-future'), true);
  assert.equal(modelMatchesProvider('GROQ', 'any-model-at-all'), true);
  assert.equal(modelMatchesProvider('GEMINI', '   '), false);
});

test('routeFitsContext skips only known models whose window is too small', () => {
  assert.equal(routeFitsContext('gpt-4o', 200_000), false); // 128k window
  assert.equal(routeFitsContext('gpt-4o', 100_000), true);
  assert.equal(routeFitsContext('mystery-model', 10_000_000), true); // unknown limits are not blocked
});

