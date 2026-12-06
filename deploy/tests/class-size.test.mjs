// The class has a fixed number of student accounts. A new email past that number is refused.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startStack } from '../local/stack.mjs';
import { client, papersSearch } from './helpers.mjs';

let stack;
before(async () => { stack = await startStack({ providerKey: null, papersSearch, env: { MAX_STUDENTS: '2' } }); });
after(async () => { delete process.env.MAX_STUDENTS; await stack.stop(); });

test('student accounts stop at the class size; registered students keep access', async () => {
  assert.equal((await client(stack, 'one@example.edu').get('/api/info')).status, 200);
  assert.equal((await client(stack, 'two@example.edu').get('/api/info')).status, 200);
  const third = await client(stack, 'three@example.edu').get('/api/info');
  assert.equal(third.status, 403); assert.equal(third.body.code, 'class_full');
  assert.equal((await client(stack, 'one@example.edu').get('/api/info')).status, 200);
});
