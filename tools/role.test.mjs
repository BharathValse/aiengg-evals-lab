// A fresh clone is a student's. Instructor tools refuse to run there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');
async function clone() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lab-role-'));
  await fs.cp(path.join(repo, 'tools'), path.join(dir, 'tools'), { recursive: true });
  await fs.mkdir(path.join(dir, 'config'));
  await fs.copyFile(path.join(repo, 'config/classroom.json'), path.join(dir, 'config/classroom.json'));
  return dir;
}
const run = (dir, args, env = {}) => { const { LAB_ROLE, ...rest } = process.env; return spawnSync(process.execPath, args, { cwd: dir, env: { ...rest, ...env }, encoding: 'utf8' }); };
const show = "import('./tools/role.mjs').then(m => console.log(m.role()))";

test('a fresh clone is a student; only a local mark or LAB_ROLE makes an instructor', async t => {
  const dir = await clone(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(run(dir, ['-e', show]).stdout.trim(), 'student');
  assert.equal(run(dir, ['-e', show], { LAB_ROLE: 'instructor' }).stdout.trim(), 'instructor');
  assert.equal(run(dir, ['-e', show], { LAB_ROLE: 'student' }).stdout.trim(), 'student');
  await fs.writeFile(path.join(dir, 'config/instructor.local.json'), '{"role":"instructor"}');
  assert.equal(run(dir, ['-e', show]).stdout.trim(), 'instructor');
});

test('class administration refuses to run for a student', async t => {
  const dir = await clone(); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const refused = run(dir, ['tools/cohort-admin.mjs', 'status']);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /instructor task/);
  await assert.rejects(fs.access(path.join(dir, 'private-data')));   // refused before it touched anything
});

test('the instructor mark is never committed', async () => {
  assert.match(await fs.readFile(path.join(repo, '.gitignore'), 'utf8'), /^config\/instructor\.local\.json$/m);
});
