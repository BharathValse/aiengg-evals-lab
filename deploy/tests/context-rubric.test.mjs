import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { checkContextRubric } from '../evals/context-rubric.mjs';

const definitions = JSON.parse(fs.readFileSync(new URL('../../config/judge-questions.json', import.meta.url), 'utf8'));
const cards = JSON.parse(fs.readFileSync(new URL('../../samples/sanitized-source-cards.json', import.meta.url), 'utf8'));

test('rubric regressions check both labels without revealing the answer key to the judge', async () => {
  const seen = [];
  const call = async (state, questions) => {
    const input = JSON.parse(state); seen.push(input);
    assert.deepEqual(Object.keys(input).sort(), ['chunk', 'query']);
    assert.deepEqual(questions, { context_relevance: definitions.questions.context_relevance });
    return { answers: { context_relevance: { noul: input.chunk.id === 'S04' ? 0.9 : 0.1 } } };
  };
  const result = await checkContextRubric(call, definitions, cards);
  assert.equal(result.passed, true);
  assert.equal(seen.length, 2);
});

test('an always-positive judge fails the unrelated control', async () => {
  const result = await checkContextRubric(async () => ({ answers: { context_relevance: { noul: 1 } } }), definitions, cards);
  assert.equal(result.passed, false);
  assert.equal(result.results[0].passed, true);
  assert.equal(result.results[1].passed, false);
});

test('unavailable decisions cannot pass either regression', async () => {
  const result = await checkContextRubric(async () => ({ answers: { context_relevance: { unavailable: true, noul: 0 } } }), definitions, cards);
  assert.equal(result.passed, false);
  assert.ok(result.results.every(check => check.probability === null && !check.passed));
});
