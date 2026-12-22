import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeterministicSastService } from '../modules/pr-review/deterministic-sast.service';
import { chunkText } from '../modules/ai-decision/vector-memory-pure';

describe('deterministic PR grounding', () => {
  it('flags secrets and destructive migrations', () => {
    const facts = DeterministicSastService.analyze('+ const key = "ghp_abcdefghijklmnopqrstuvwxyz12"\n+ DROP TABLE users;', ['src/auth.ts']);
    assert.ok(facts.some((f) => f.category === 'SECRET'));
    assert.ok(facts.some((f) => f.category === 'MIGRATION'));
  });

  it('computes blast radius from changed files', () => {
    const blast = DeterministicSastService.blastRadius(['src/auth/login.ts', 'prisma/schema.prisma'], []);
    assert.ok(blast.score > 0);
    assert.equal(blast.securityTouched, true);
  });

  it('parses SARIF results into grounded facts', () => {
    const facts = DeterministicSastService.parseSarif({
      runs: [{ tool: { driver: { name: 'semgrep' } }, results: [{ ruleId: 'sql-injection', level: 'error', message: { text: 'Possible injection' } }] }],
    });
    assert.equal(facts.length, 1);
    assert.equal(facts[0].category, 'SARIF');
  });
});

describe('vector chunking', () => {
  it('creates overlapping chunks for long documents', () => {
    const text = Array.from({ length: 1600 }, (_, i) => `word${i}`).join(' ');
    const chunks = chunkText(text, 650, 80);
    assert.ok(chunks.length >= 2);
  });
});
