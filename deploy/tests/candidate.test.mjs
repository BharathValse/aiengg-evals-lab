import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateCandidate } from '../evals/candidate.mjs';

const options = { stage: 'deterministic', providerKey: 'test-provider-key', email: 'ci@example.com', version: 'test-commit' };
test('release candidate evals refuse a missing real provider key before starting', async () => {
  let started = false;
  await assert.rejects(evaluateCandidate({ ...options, providerKey: '', start: async () => { started = true; } }), /real provider/);
  assert.equal(started, false);
});
test('release candidate evals reject a simulated provider and still clean up', async () => {
  let stopped = false, evaluated = false;
  await assert.rejects(evaluateCandidate({ ...options, start: async () => ({ usingFakeProvider: true, stop: async () => { stopped = true; } }), evaluate: async () => { evaluated = true; } }), /simulated/);
  assert.equal(stopped, true); assert.equal(evaluated, false);
});
test('candidate evaluates its own endpoint and returns failure without deploying', async () => {
  let stopped = false;
  const result = await evaluateCandidate({ ...options,
    start: async input => { assert.equal(input.version, options.version); return { url: 'http://127.0.0.1:1234', studentKey: input.studentKey, usingFakeProvider: false, stop: async () => { stopped = true; } }; },
    evaluate: async input => { assert.equal(input.url, 'http://127.0.0.1:1234'); assert.equal(input.stage, 'deterministic'); return { passed: false }; },
  });
  assert.equal(result.passed, false); assert.equal(stopped, true);
});
test('a failed judge call still stops the candidate stack', async () => {
  let stopped = false;
  await assert.rejects(evaluateCandidate({ ...options, stage: 'judge', start: async () => ({ usingFakeProvider: false, stop: async () => { stopped = true; } }), evaluate: async () => { throw new Error('provider unavailable'); } }), /provider unavailable/);
  assert.equal(stopped, true);
});
