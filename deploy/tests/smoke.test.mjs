import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startStack } from '../local/stack.mjs';
import { client } from './client.mjs';

let stack, alice;
before(async () => { stack = await startStack({ providerKey: null }); alice = client(stack, 'alice@example.edu'); });
after(async () => { await stack.stop(); });

test('a question goes gateway -> queue -> agent container -> tools -> answer with a citation', async () => {
  const run = await alice.post('/api/bot', { query: 'What is RAG?' });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.equal(run.body.status, 'succeeded');
  assert.match(run.body.answer, /\]\(https:\/\//);
  assert.ok(run.body.citations.length >= 1);
  assert.equal(run.body.guard.citation, 'passed');
  assert.equal(run.body.tool_results[0].tool, 'course__search_sources');
});
