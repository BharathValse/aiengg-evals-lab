// Evaluate this checkout before touching AWS. Only the managed database/queue/container
// infrastructure is local; generation, guard and judge calls use the real provider.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startStack } from '../local/stack.mjs';
import { runPipeline } from './run.mjs';

export async function evaluateCandidate({ stage, providerKey, email, version, limit = Number(process.env.EVAL_LIMIT ?? 0), out = 'deploy/eval-output', start = startStack, evaluate = runPipeline }) {
  if (!['deterministic', 'judge'].includes(stage)) throw new Error('Choose --stage deterministic or judge');
  if (!providerKey?.trim()) throw new Error('OPENAI_API_KEY is required: release evals must use the real provider');
  if (!email || !version) throw new Error('CI_EMAIL and candidate commit version are required');
  const stack = await start({ providerKey, studentKey: randomBytes(32).toString('base64url'), version });
  try {
    if (stack.usingFakeProvider) throw new Error('Refusing to release from simulated model evaluations');
    return await evaluate({ url: stack.url, key: stack.studentKey, email, stage, out, limit });
  } finally {
    await stack.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), stage = args[args.indexOf('--stage') + 1];
  try {
    const { requireInstructor } = await import('../../tools/role.mjs');
    requireInstructor('Running release candidate evaluations with provider credentials');
    const result = await evaluateCandidate({ stage, providerKey: process.env.OPENAI_API_KEY, email: process.env.CI_EMAIL, version: process.env.CANDIDATE_SHA ?? process.env.GITHUB_SHA });
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) {
    console.error(error.message); process.exitCode = 1;
  }
}
