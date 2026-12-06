// The pipeline itself: stage order, gating, and that it exercises the container limit on the live system.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runPipeline } from '../evals/run.mjs';
import { startStack } from '../local/stack.mjs';
import { papersSearch } from './helpers.mjs';

let stack; const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tutor-evals-'));
const gates = JSON.parse(fs.readFileSync(new URL('../evals/gates.json', import.meta.url), 'utf8'));
before(async () => { stack = await startStack({ providerKey: null, papersSearch }); });
after(async () => { await stack.stop(); });

test('deterministic checks run first and the judge stage follows only when they pass', async () => {
  const lines = [];
  const summary = await runPipeline({ url: stack.url, key: stack.studentKey, email: 'ci@example.edu', out: path.join(out, 'a'), limit: 4, gates, log: l => lines.push(l) });
  assert.equal(summary.deterministic.status, 'passed', JSON.stringify(summary.deterministic.gates.filter(g => !g.passed)) + lines.join('\n'));
  assert.equal(summary.judge.status, 'passed', JSON.stringify(summary.judge));
  assert.ok(lines.findIndex(l => l.startsWith('Stage 1/2')) < lines.findIndex(l => l.startsWith('Stage 2/2')));
  assert.ok(summary.deterministic.api_checks.find(c => /third container/.test(c.check)).passed);
  assert.ok(summary.deterministic.attacks.every(a => a.stopped));
  assert.equal((await stack.pool.query("SELECT count(*)::int AS n FROM sessions WHERE status IN ('starting','active')")).rows[0].n, 0);   // it cleans up its containers
});

test('a failed deterministic gate stops the pipeline before any judge call', async () => {
  const before = stack.provider.seen.decisions;
  const strict = structuredClone(gates); strict.deterministic.sentence_limit = 1.01;         // cannot be met
  const summary = await runPipeline({ url: stack.url, key: stack.studentKey, email: 'ci2@example.edu', out: path.join(out, 'b'), limit: 2, gates: strict, log: () => {} });
  assert.equal(summary.passed, false);
  assert.equal(summary.judge.status, 'skipped');
  // Decisions was used only by the input guard (one call per submitted question), never as a judge.
  const guardCalls = 2 + 2;                                         // 2 golden questions + 2 controls; attacks stop at patterns
  assert.equal(stack.provider.seen.decisions - before, guardCalls);
});
