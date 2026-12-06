import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy-pipeline.yml', import.meta.url), 'utf8');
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

const trigger = fs.readFileSync(new URL('../../.github/workflows/deploy-tutor.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
test('direct pushes and merged PR pushes always reach the trusted deployment pipeline', () => {
  assert.ok(trigger.includes("  push:\n    branches: [main, 'feature/**']"));
  assert.ok(trigger.includes('uses: coding-parrot/aiengg-evals-lab/.github/workflows/deploy-pipeline.yml@main'));
  // Never discard a merge's push in favour of another event that may not start.
  assert.doesNotMatch(trigger, /pull_request_target:|pull_request:|merge_commit_sha|needs: route|paths(?:-ignore)?:/);
  assert.ok(trigger.includes("if: github.repository == 'coding-parrot/aiengg-evals-lab'"));
  assert.ok(trigger.includes("github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/feature/')"));
});
test('PRs from forks get checks on opening and updates, without deployment credentials', () => {
  const checks = fs.readFileSync(new URL('../../.github/workflows/pr-checks.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(checks.includes("  pull_request:\n    branches: [main, 'feature/**']"));
  assert.ok(checks.includes('types: [opened, synchronize, reopened, ready_for_review, edited]'));
  assert.ok(checks.includes('contents: read'));
  assert.ok(checks.includes('persist-credentials: false'));
  assert.ok(checks.includes('run: npm test'));
  assert.doesNotMatch(checks, /pull_request_target:|secrets\.|secrets:|id-token:|configure-aws-credentials|deploy-pipeline|paths(?:-ignore)?:/);
});
test("a feature branch gets the dev stack, a tenth of the questions, and main's template and gates", () => {
  assert.ok(workflow.includes("STACK: ${{ (github.ref_name == 'main' && inputs.candidate_sha == '') && 'aiengg-tutor' || 'aiengg-tutor-dev' }}"));
  assert.ok(workflow.includes("EVAL_LIMIT: ${{ (github.ref_name == 'main' && inputs.candidate_sha == '') && '0' || '2' }}"));
  assert.ok(jobs.deploy.includes('cp trusted/deploy/infra/stack.yaml deploy/infra/stack.yaml'));
  for (const job of ['evals-deterministic', 'evals-judge']) assert.ok(jobs[job].includes('cp trusted/deploy/evals/gates.json'));
});

const fork = fs.readFileSync(new URL('../../.github/workflows/feature-from-fork.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
test('a pull request from any fork becomes a feature branch and a dev deployment, never the class one', () => {
  assert.ok(fork.includes('pull_request_target:'));
  assert.ok(fork.includes('github.event.pull_request.head.repo.full_name != github.repository'));
  assert.ok(fork.includes('uses: coding-parrot/aiengg-evals-lab/.github/workflows/deploy-pipeline.yml@main'));
  assert.ok(fork.includes('candidate_sha: ${{ github.event.pull_request.head.sha }}'));
  assert.ok(fork.includes("grep -q '^\\.github/workflows/'"));                   // workflow edits are not mirrored
  // The fork's code is never checked out or run in the job that can write to this repository.
  const mirror = fork.slice(fork.indexOf('  mirror:'), fork.indexOf('  pipeline:'));
  assert.ok(!/actions\/checkout|npm |node /.test(mirror));
  // Any run that carries a candidate commit is a feature run, whatever branch started it.
  assert.ok(!/github\.ref_name == 'main' &&(?! inputs\.candidate_sha == '')/.test(workflow));
  assert.ok(workflow.includes("ref: '${{ inputs.candidate_sha || github.sha }}', persist-credentials: false"));
});
