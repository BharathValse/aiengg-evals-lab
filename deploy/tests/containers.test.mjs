// The one rate-limited action is starting an agent container. A student may hold at most two at a time.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startStack } from '../local/stack.mjs';
import { client, papersSearch, until } from './helpers.mjs';

let stack;
before(async () => { stack = await startStack({ providerKey: null, papersSearch, env: { CONTAINER_LAUNCHES_PER_STUDENT: '4', HEARTBEAT_SECONDS: '1', HEARTBEAT_MISS_SECONDS: '3' } }); });
after(async () => { await stack.stop(); });
const liveRows = async email => (await stack.pool.query("SELECT s.id, s.container_ref FROM sessions s JOIN students u ON u.id = s.student_id WHERE u.email = $1 AND s.status IN ('starting','active')", [email])).rows;

test('a student gets two agent containers; the third is refused', async () => {
  const alice = client(stack, 'alice@example.edu');
  const first = await alice.post('/api/sessions'), second = await alice.post('/api/sessions');
  assert.equal(first.status, 201); assert.equal(second.status, 201);
  const third = await alice.post('/api/sessions');
  assert.equal(third.status, 429);
  assert.equal(third.body.code, 'container_limit');
  assert.equal((await alice.get('/api/sessions')).body.sessions.length, 2);
  assert.equal((await alice.get('/api/info')).body.active_containers, 2);
  // Two real agent processes are running for her, not three.
  await until(async () => (await alice.get('/api/sessions')).body.sessions.every(s => s.status === 'active'));
  assert.equal(stack.launcher.running(), 2);
});

test('the limit is per student: another student still gets theirs', async () => {
  const bob = client(stack, 'bob@example.edu');
  assert.equal((await bob.post('/api/sessions')).status, 201);
  assert.equal((await liveRows('alice@example.edu')).length, 2);
});

test('with two containers active, asking a question reuses one instead of starting a third', async () => {
  const alice = client(stack, 'alice@example.edu');
  const run = await alice.post('/api/bot', { query: 'What is RAG?' });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.equal((await liveRows('alice@example.edu')).length, 2);
});

test('ending a container frees the slot', async () => {
  const alice = client(stack, 'alice@example.edu');
  const [one] = (await alice.get('/api/sessions')).body.sessions;
  assert.equal((await alice.del(`/api/sessions/${one.session_id}`)).body.ended, true);
  assert.equal((await alice.post('/api/sessions')).status, 201);
  assert.equal((await alice.post('/api/sessions')).body.code, 'container_limit');
});

test('five simultaneous requests from one student still start only two containers', async () => {
  const carol = client(stack, 'carol@example.edu');
  const results = await Promise.all(Array.from({ length: 5 }, () => carol.post('/api/sessions')));
  assert.equal(results.filter(r => r.status === 201).length, 2);
  assert.equal(results.filter(r => r.status === 429 && r.body.code === 'container_limit').length, 3);
  assert.equal((await liveRows('carol@example.edu')).length, 2);
});

test('a container that dies without saying so stops counting after its heartbeat is missed', async () => {
  const dave = client(stack, 'dave@example.edu');
  await dave.post('/api/sessions'); await dave.post('/api/sessions');
  await until(async () => (await dave.get('/api/sessions')).body.sessions.every(s => s.status === 'active'));
  const [victim] = await liveRows('dave@example.edu');
  process.kill(Number(victim.container_ref));                       // crash, no goodbye
  // The slot frees when the launcher sees the exit or, failing that, when heartbeats stop. Either way, soon.
  await until(async () => (await dave.post('/api/sessions')).status === 201, 12000);
  assert.ok(!(await liveRows('dave@example.edu')).some(r => r.container_ref === victim.container_ref));
  assert.equal((await liveRows('dave@example.edu')).length, 2);
});

test('container creation is rate limited per student', async () => {
  const erin = client(stack, 'erin@example.edu');
  for (let i = 0; i < 4; i++) {
    const made = await erin.post('/api/sessions');
    assert.equal(made.status, 201, `launch ${i + 1}`);
    await erin.del(`/api/sessions/${made.body.session_id}`);
  }
  const fifth = await erin.post('/api/sessions');
  assert.equal(fifth.status, 429);
  assert.equal(fifth.body.code, 'container_rate_limit');
  assert.ok(Number(fifth.headers.get('retry-after')) > 0);
});

test('nothing else is rate limited', async () => {
  const frank = client(stack, 'frank@example.edu');
  const calls = await Promise.all(Array.from({ length: 40 }, () => frank.get('/api/info')));
  assert.ok(calls.every(r => r.status === 200));
  const asks = await Promise.all(Array.from({ length: 8 }, () => frank.post('/api/tasks', { query: 'What is RAG?' })));
  assert.ok(asks.every(r => r.status === 202), JSON.stringify(asks.map(r => r.body)));
});
