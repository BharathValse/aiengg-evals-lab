// Who is using this checkout. Everyone is a student unless this machine has been marked as the instructor's.
// The mark is a local, Git-ignored file (or LAB_ROLE=instructor for a server or pipeline); it is never in the
// repository, so a fresh clone is always a student's.
import fs from 'node:fs';
const marker = new URL('../config/instructor.local.json', import.meta.url);
export const role = () => (process.env.LAB_ROLE === 'instructor' || fs.existsSync(marker) ? 'instructor' : 'student');
export function requireInstructor(what) {
  if (role() === 'instructor') return;
  throw new Error(`${what} is an instructor task and this checkout is a student's (the default). Students use node tools/lab.mjs connect, doctor and ask, and the checkpoints in START-HERE.md. See "Students and the instructor" in AGENTS.md.`);
}
