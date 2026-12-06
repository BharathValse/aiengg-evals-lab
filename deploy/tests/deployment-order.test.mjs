import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy-tutor.yml', import.meta.url), 'utf8');
const jobs = Object.fromEntries([...workflow.matchAll(/^  ([\w-]+):\r?\n([\s\S]*?)(?=^  [\w-]+:\r?\n|$(?![\s\S]))/gm)].map(m => [m[1], m[2]]));
const needs = job => (job.match(/^    needs: (.+)$/m)?.[1] ?? '').split('#')[0].replace(/[\[\]]/g, '').split(',').map(s => s.trim());

test('production deployment depends on both successful pre-deployment eval jobs', () => {
  assert.deepEqual(needs(jobs['evals-deterministic']), ['test']);
  assert.deepEqual(needs(jobs['evals-judge']), ['evals-deterministic']);
  assert.deepEqual(needs(jobs.deploy), ['test', 'evals-deterministic', 'evals-judge']);
  assert.doesNotMatch(jobs.deploy, /always\(\)|continue-on-error/);
  assert.doesNotMatch(workflow, /^  rollback:|previous_image|previous_version/m);
  assert.match(jobs.test, /if: github\.repository == 'coding-parrot\/aiengg-evals-lab'/);
});
test('eval jobs use candidate code and real provider credentials without production deployment access', () => {
  for (const [job, stage] of [['evals-deterministic', 'deterministic'], ['evals-judge', 'judge']]) {
    assert.ok(jobs[job].includes(`node deploy/evals/candidate.mjs --stage ${stage}`));
    assert.match(jobs[job], /OPENAI_API_KEY:/);
    assert.doesNotMatch(jobs[job], /configure-aws-credentials|cloudformation deploy|needs\.deploy|continue-on-error/);
  }
});
