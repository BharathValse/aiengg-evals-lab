// The server gateway: the only public door, and stateless (all state is in Postgres and SQS).
//   student -> authenticate (shared key + email) -> validate input -> guard -> PERSIST task -> SEND to the
//   session's queue -> agent container -> RESULT queue -> POLL -> student reads the task.
// It also starts agent containers (the one rate-limited action) and issues the short-lived tokens that
// agents present to the LLM gateway and the MCP gateway.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { limits, models, required, urls } from '../shared/config.mjs';
import { migrate, transaction, connect } from '../shared/db.mjs';
import { validEmail } from '../shared/guard.mjs';
import { call, fail, listen, log, readJson, send, serve } from '../shared/http.mjs';
import { createQueue, deleteQueue, receive, sendMessage, sqs } from '../shared/queue.mjs';
import { bearer, check, mint } from '../shared/tokens.mjs';

const NAME = 'server-gateway';
const hash = text => createHash('sha256').update(text).digest();
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(hash(a), hash(b));
export const studentIdFor = email => `stu_${hash(email.trim().toLowerCase()).toString('hex').slice(0, 20)}`;
const LIVE = "('starting','active')", OPEN = "('queued','running')", DONE = new Set(['succeeded', 'failed', 'blocked', 'escalated', 'timed_out']);
const REFUSAL = 'I can\'t help with that request. Ask me about AI engineering, system design or programming and I\'ll gladly help.';
const ESCALATED = 'I\'m not sure I should answer this one, so I\'ve passed it to an instructor to review.';

export function createServerGateway({ pool, queue, launcher, privateKey, publicKey, studentKey, studentKeySha256, resultsQueueUrl, queuePrefix = 'tutor', llmUrl = urls().llmGateway, agentScopes = (process.env.AGENT_MCP_SCOPES ?? 'mcp:course.search_sources,mcp:course.save_note,mcp:papers.search_papers').split(','), allowedEmails = null, config = limits(), version = process.env.APP_VERSION ?? 'dev' }) {
  const studentKeyHash = studentKeySha256 ? Buffer.from(studentKeySha256, 'hex') : null;
  if (studentKeyHash && studentKeyHash.length !== 32) throw new Error('STUDENT_API_KEY_SHA256 must be 64 hex characters');
  if (!studentKeyHash && !studentKey) throw new Error('Set STUDENT_API_KEY_SHA256 or STUDENT_API_KEY');
  if (config.tokenTtlSeconds <= config.taskTimeoutSeconds) throw new Error('TOKEN_TTL_SECONDS must exceed TASK_TIMEOUT_SECONDS');
  const token = (claims, ttl = config.tokenTtlSeconds) => mint(privateKey, { iss: 'tutor-sts', ...claims }, ttl);

  // ---- who is calling ----------------------------------------------------------------------------------
  async function student(req) {
    // The deployment holds only the SHA-256 of the shared key, so the key itself is never stored in AWS.
    const given = bearer(req);
    const keyOk = studentKeyHash ? typeof given === 'string' && timingSafeEqual(hash(given), studentKeyHash) : sameSecret(given, studentKey);
    if (!keyOk) throw fail(401, 'Enter the shared student API key', 'bad_key');
    const email = String(req.headers['x-student-email'] ?? '').trim().toLowerCase();
    if (!validEmail(email)) throw fail(400, 'Send your email in the X-Student-Email header (run: node tools/lab.mjs connect)', 'email_required');
    if (allowedEmails && !allowedEmails.has(email)) throw fail(403, 'This email is not on the class list', 'email_not_allowed');
    const id = studentIdFor(email);
    // First sight of an email registers the student. Simultaneous first requests must not collide.
    // New accounts stop at the class size; students already registered are never locked out.
    await pool.query('INSERT INTO students (id, email) SELECT $1, $2 WHERE (SELECT count(*) FROM students) < $3 ON CONFLICT DO NOTHING', [id, email, config.maxStudents]);
    if (!(await pool.query('SELECT 1 FROM students WHERE id = $1', [id])).rowCount) throw fail(403, `The class is full (${config.maxStudents} student accounts)`, 'class_full');
    return { id, email };
  }

  // ---- containers --------------------------------------------------------------------------------------
  async function endSession(id, reason) {
    const row = (await pool.query(`UPDATE sessions SET status = CASE WHEN $2 = 'failed' THEN 'failed' ELSE 'ended' END, ended_at = now(), end_reason = $3 WHERE id = $1 AND status IN ${LIVE} RETURNING container_ref, queue_url`, [id, reason === 'launch_failed' ? 'failed' : 'ended', reason])).rows[0];
    if (!row) return false;
    await pool.query(`UPDATE tasks SET status = 'failed', error = 'session ended', finished_at = now() WHERE session_id = $1 AND status IN ${OPEN}`, [id]);
    if (row.container_ref) await launcher.stop(row.container_ref).catch(() => {});
    if (row.queue_url) await deleteQueue(queue, row.queue_url);
    log(NAME, 'session_ended', { session: id, reason });
    return true;
  }
  // A container that stopped without saying so must not hold one of the student's two slots forever.
  async function reap(studentId = null) {
    const stale = (await pool.query(`SELECT id FROM sessions WHERE status IN ${LIVE} AND ($1::text IS NULL OR student_id = $1) AND (
        (status = 'starting' AND created_at < now() - make_interval(secs => $2)) OR
        (status = 'active' AND last_seen_at < now() - make_interval(secs => $3)) OR
        created_at < now() - make_interval(secs => $4))`, [studentId, config.sessionStartSeconds, config.heartbeatMissSeconds, config.sessionMaxSeconds])).rows;
    for (const s of stale) await endSession(s.id, 'reaped');
  }

  async function createSession(who) {
    await reap(who.id);
    const id = `ses_${randomUUID()}`;
    // One transaction under a per-student lock: two simultaneous requests cannot both take the last slot.
    // The decision is made while holding the lock and uses only this one connection.
    const refusal = await transaction(pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [who.id]);
      const me = (await db.query(`SELECT cooldown_until, (SELECT count(*)::int FROM sessions WHERE student_id = $1 AND status IN ${LIVE}) AS live,
          (SELECT count(*)::int FROM container_launches WHERE student_id = $1 AND outcome = 'started' AND created_at > now() - make_interval(secs => $2)) AS mine,
          (SELECT count(*)::int FROM container_launches WHERE outcome = 'started' AND created_at > now() - interval '60 seconds') AS everyone
        FROM students WHERE id = $1`, [who.id, config.containerLaunchWindowSeconds])).rows[0];
      if (me.cooldown_until && me.cooldown_until > new Date()) return { code: 'cooldown', message: 'Container creation is paused for this account after repeated blocked requests', retryAfter: Math.ceil((me.cooldown_until - Date.now()) / 1000) };
      if (me.live >= config.maxActiveContainersPerStudent) return { code: 'container_limit', message: `You already have ${me.live} active agent containers (limit ${config.maxActiveContainersPerStudent}). End one first.` };
      if (me.mine >= config.containerLaunchesPerStudent) return { code: 'container_rate_limit', message: 'Too many containers started recently; wait and retry', retryAfter: config.containerLaunchWindowSeconds };
      if (me.everyone >= config.containerLaunchesGlobalPerMinute) return { code: 'container_rate_limit', message: 'The class is starting containers too quickly; retry shortly', retryAfter: 60 };
      await db.query("INSERT INTO sessions (id, student_id, status) VALUES ($1,$2,'starting')", [id, who.id]);
      await db.query("INSERT INTO container_launches (student_id, outcome) VALUES ($1,'started')", [who.id]);
      return null;
    });
    if (refusal) {
      await pool.query('INSERT INTO container_launches (student_id, outcome) VALUES ($1,$2)', [who.id, refusal.code]);
      throw fail(429, refusal.message, refusal.code, { retryable: refusal.code !== 'container_limit', retryAfter: refusal.retryAfter });
    }
    let queueUrl;
    try {
      queueUrl = await createQueue(queue, `${queuePrefix}-sess-${id.slice(4)}`, { student_id: who.id });
      await pool.query('UPDATE sessions SET queue_url = $2 WHERE id = $1', [id, queueUrl]);
      // The container's own identity: good only for asking this gateway for per-hop tokens.
      const workloadToken = token({ sub: `agent:${id}`, aud: 'sts', session_id: id, student_id: who.id }, config.sessionMaxSeconds + 120);
      const ref = await launcher.start({ id, studentId: who.id, queueUrl, workloadToken });
      await pool.query('UPDATE sessions SET container_ref = $2 WHERE id = $1', [id, ref]);
    } catch (e) {
      await endSession(id, 'launch_failed');
      log(NAME, 'launch_failed', { session: id, message: e.message });
      throw fail(503, 'Could not start an agent container', 'launch_failed', { retryable: true });
    }
    log(NAME, 'session_started', { session: id, student: who.id });
    return { session_id: id, status: 'starting' };
  }
  const liveSession = async (who, id) => (await pool.query(`SELECT id, queue_url, status FROM sessions WHERE student_id = $1 AND status IN ${LIVE} AND ($2::text IS NULL OR id = $2) ORDER BY created_at DESC LIMIT 1`, [who.id, id ?? null])).rows[0];

  // ---- tasks -------------------------------------------------------------------------------------------
  function validQuery(query) {
    if (typeof query !== 'string' || !query.trim()) throw fail(400, 'query must be a non-empty string', 'invalid_query');
    if (Buffer.byteLength(query) > config.maxQueryBytes) throw fail(413, 'query too long', 'too_large');
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(query)) throw fail(400, 'query contains control characters', 'invalid_query');
    return query.trim();
  }
  async function finishWithoutAgent(who, query, status, answer, guard) {
    const id = `tsk_${randomUUID()}`;
    await pool.query("INSERT INTO tasks (id, student_id, query, status, result, deadline_at, finished_at) VALUES ($1,$2,$3,$4,$5, now(), now())", [id, who.id, query, status, JSON.stringify({ query, route: 'ai_tutor', answer, citations: [], retrieved_context: [], tool_results: [], guard, agent_version: version, run_id: id })]);
    if (status === 'escalated') await pool.query('INSERT INTO escalations (task_id, student_id, reason, detail) VALUES ($1,$2,$3,$4)', [id, who.id, 'guard_unsure', JSON.stringify(guard)]);
    if (status === 'blocked') {
      // Suspicious user: close their conversations and pause container creation; a person reviews it.
      const recent = (await pool.query("SELECT count(*)::int AS n FROM tasks WHERE student_id = $1 AND status = 'blocked' AND created_at > now() - make_interval(secs => $2)", [who.id, config.cooldownSeconds])).rows[0].n;
      if (recent >= config.blockedTasksBeforeCooldown) {
        await pool.query('UPDATE students SET cooldown_until = now() + make_interval(secs => $2) WHERE id = $1', [who.id, config.cooldownSeconds]);
        for (const s of (await pool.query(`SELECT id FROM sessions WHERE student_id = $1 AND status IN ${LIVE}`, [who.id])).rows) await endSession(s.id, 'suspicious_student');
        await pool.query('INSERT INTO escalations (task_id, student_id, reason, detail) VALUES ($1,$2,$3,$4)', [id, who.id, 'repeated_blocked_requests', JSON.stringify({ blocked_recently: recent })]);
      }
    }
    log(NAME, 'task_' + status, { task: id, student: who.id, reason: guard.reason });
    return { task_id: id, session_id: null, status };
  }
  async function submitTask(who, body) {
    const query = validQuery(body.query);
    if (body.session_id !== undefined && typeof body.session_id !== 'string') throw fail(400, 'Invalid session_id', 'invalid_session');
    // Guard before anything is queued: malicious instructions are stopped at the door.
    const guard = await call(`${llmUrl}/v1/guard`, { token: token({ sub: who.id, aud: 'llm-gateway', scope: ['llm:guard'], act_chain: [`student:${who.id}`, NAME] }), body: { text: query }, timeoutMs: (config.llmTimeoutSeconds + 10) * 1000 })
      .catch(e => { throw fail(503, 'The safety check is unavailable; retry shortly', 'guard_unavailable', { retryable: true, cause: e.message }); });
    if (guard.verdict === 'block') return finishWithoutAgent(who, query, 'blocked', REFUSAL, guard);
    if (guard.verdict !== 'allow') return finishWithoutAgent(who, query, 'escalated', ESCALATED, guard);
    let session = await liveSession(who, body.session_id);
    if (!session && body.session_id) throw fail(404, 'No such active session', 'invalid_session');
    if (!session) {
      // Several first questions can arrive together; whoever loses the race for a slot uses the winner's container.
      const made = await createSession(who).catch(async e => { if (e.code === 'container_limit' && await liveSession(who)) return null; throw e; });
      session = await liveSession(who, made?.session_id);
    }
    // A session picked up while another request is still creating it has no queue yet: wait for it.
    for (let waited = 0; session && !session.queue_url && waited < 15000; waited += 200) {
      await new Promise(resolve => setTimeout(resolve, 200));
      session = await liveSession(who, session.id);
    }
    if (!session?.queue_url) throw fail(503, 'Your container is still starting; try again in a few seconds', 'session_starting', { retryable: true, retryAfter: 5 });
    const id = `tsk_${randomUUID()}`;
    const deadline = (await pool.query("INSERT INTO tasks (id, session_id, student_id, query, status, deadline_at) VALUES ($1,$2,$3,$4,'queued', now() + make_interval(secs => $5)) RETURNING deadline_at", [id, session.id, who.id, query, config.taskTimeoutSeconds + (session.status === 'starting' ? config.sessionStartSeconds : 0)])).rows[0].deadline_at;
    await sendMessage(queue, session.queue_url, { task_id: id, session_id: session.id, query, deadline_at: deadline });
    return { task_id: id, session_id: session.id, status: 'queued' };
  }
  async function readTask(who, id, waitSeconds = 0) {
    const until = Date.now() + Math.min(Math.max(waitSeconds, 0), 120) * 1000;
    for (;;) {
      const row = (await pool.query('SELECT id, session_id, status, result, error, created_at, finished_at FROM tasks WHERE id = $1 AND student_id = $2', [id, who.id])).rows[0];
      if (!row) throw fail(404, 'No such task', 'not_found');
      if (DONE.has(row.status) || Date.now() >= until) return { task_id: row.id, session_id: row.session_id, status: row.status, result: row.result, error: row.error, created_at: row.created_at, finished_at: row.finished_at };
      await new Promise(r => setTimeout(r, 400));
    }
  }

  // ---- background work (any replica may do it) --------------------------------------------------------------
  let running = false; const abort = new AbortController();
  async function pollResults() {
    while (running) {
      let messages = [];
      try { messages = await receive(queue, resultsQueueUrl, { waitSeconds: 5, signal: abort.signal }); }
      catch (e) { if (running) { log(NAME, 'results_poll_error', { message: e.message }); await new Promise(r => setTimeout(r, 2000)); } continue; }
      for (const m of messages) {
        const b = m.body;
        try {
          if (b?.type === 'status') await pool.query("UPDATE tasks SET status = 'running' WHERE id = $1 AND session_id = $2 AND status = 'queued'", [b.task_id, b.session_id]);
          else if (b?.task_id && ['succeeded', 'failed', 'timed_out'].includes(b.status)) await pool.query(`UPDATE tasks SET status = $3, result = $4, error = $5, finished_at = now() WHERE id = $1 AND session_id = $2 AND status IN ${OPEN}`, [b.task_id, b.session_id, b.status, b.result ? JSON.stringify(b.result) : null, b.error ?? null]);
          await m.done();
        } catch (e) { log(NAME, 'result_store_error', { message: e.message }); }
      }
    }
  }
  async function sweep() {
    await pool.query(`UPDATE tasks SET status = 'timed_out', error = 'deadline passed', finished_at = now() WHERE status IN ${OPEN} AND deadline_at < now()`);
    await reap();
  }
  let sweeper;

  // ---- public API ----------------------------------------------------------------------------------------
  const publicServer = serve(NAME, async (req, res, url) => {
    const path = url.pathname;
    if (!path.startsWith('/api/')) throw fail(404, 'Not found', 'not_found');
    const who = await student(req);
    const body = req.method === 'POST' ? await readJson(req, config.maxBodyBytes) : {};
    if (req.method === 'GET' && path === '/api/info') {
      const live = (await pool.query(`SELECT count(*)::int AS n FROM sessions WHERE student_id = $1 AND status IN ${LIVE}`, [who.id])).rows[0].n;
      return { lab_scope: 'tutor_only', deployment: version, access_mode: 'shared_student_key_with_email', student: who.id, active_containers: live, max_active_containers: config.maxActiveContainersPerStudent, openai_model: models().agent, judge_provider: 'openai_decisions', judge_model: models().judge, task_timeout_seconds: config.taskTimeoutSeconds };
    }
    if (path === '/api/sessions' && req.method === 'POST') return send(res, 201, await createSession(who));
    if (path === '/api/sessions' && req.method === 'GET') { await reap(who.id); return { sessions: (await pool.query(`SELECT id AS session_id, status, created_at, last_seen_at FROM sessions WHERE student_id = $1 AND status IN ${LIVE} ORDER BY created_at`, [who.id])).rows }; }
    const session = path.match(/^\/api\/sessions\/(ses_[0-9a-f-]{36})$/);
    if (session && req.method === 'DELETE') {
      const mine = (await pool.query('SELECT 1 FROM sessions WHERE id = $1 AND student_id = $2', [session[1], who.id])).rowCount;
      if (!mine) throw fail(404, 'No such session', 'not_found');
      return { ended: await endSession(session[1], 'student_request') };
    }
    if (path === '/api/tasks' && req.method === 'POST') return send(res, 202, await submitTask(who, body));
    const task = path.match(/^\/api\/tasks\/(tsk_[0-9a-f-]{36})$/);
    if (task && req.method === 'GET') return readTask(who, task[1], Number(url.searchParams.get('wait') ?? 0));
    // Same contract as the earlier lab endpoint (ask, get the answer), but the wait is bounded so it works
    // behind a proxy with a short timeout: after `wait` seconds the reply is 202 with a task_id to poll.
    const bot = path.match(/^\/api\/bot(?:\/(tsk_[0-9a-f-]{36}))?$/);
    if (bot && ((req.method === 'POST' && !bot[1]) || (req.method === 'GET' && bot[1]))) {
      const wait = Math.min(Number(url.searchParams.get('wait') ?? 25) || 0, 50);
      const taskId = bot[1] ?? (await submitTask(who, body)).task_id;
      const done = await readTask(who, taskId, wait);
      if (!DONE.has(done.status)) return send(res, 202, { task_id: done.task_id, session_id: done.session_id, status: done.status, poll: `/api/bot/${done.task_id}` });
      if (!done.result) throw fail(done.status === 'timed_out' ? 504 : 502, `Task ${done.status}: ${done.error ?? 'no result'}`, `task_${done.status}`, { retryable: true });
      return { ...done.result, task_id: done.task_id, session_id: done.session_id, status: done.status };
    }
    if (path === '/api/judge' && req.method === 'POST') {
      return call(`${llmUrl}/v1/judge`, { token: token({ sub: who.id, aud: 'llm-gateway', scope: ['llm:judge'], act_chain: [`student:${who.id}`, NAME] }), body: { state: body.state, questions: body.questions }, timeoutMs: (config.llmTimeoutSeconds * 3 + 10) * 1000 });
    }
    throw fail(404, 'Not found', 'not_found');
  });

  // ---- internal API: agent containers only, on a port the load balancer does not expose ----------------------
  const internalServer = serve(`${NAME}-internal`, async (req, _res, url) => {
    if (req.method !== 'POST') throw fail(405, 'Method not allowed', 'method');
    const claims = check(publicKey, bearer(req), 'sts');
    const body = await readJson(req, 4000);
    // The agent registry: the container must belong to a session that is still alive.
    const session = (await pool.query(`SELECT id, student_id, status FROM sessions WHERE id = $1 AND status IN ${LIVE}`, [claims.session_id])).rows[0];
    if (!session || claims.sub !== `agent:${session.id}`) throw fail(410, 'Session is no longer active', 'session_gone', { retryable: false });
    if (url.pathname === '/internal/heartbeat') { await pool.query("UPDATE sessions SET status = 'active', last_seen_at = now() WHERE id = $1", [session.id]); return { ok: true }; }
    if (url.pathname === '/internal/end') { await endSession(session.id, String(body.reason ?? 'agent_exit').slice(0, 60)); return { ok: true }; }
    if (url.pathname === '/internal/sts/token') {
      const task = (await pool.query(`SELECT id FROM tasks WHERE id = $1 AND session_id = $2 AND status IN ${OPEN}`, [body.task_id, session.id])).rows[0];
      if (!task) throw fail(403, 'Task does not belong to this session or is closed', 'task_mismatch', { retryable: false });
      const scope = body.audience === 'llm-gateway' ? ['llm:generate'] : body.audience === 'mcp-gateway' ? agentScopes : null;
      if (!scope) throw fail(400, 'Unknown audience', 'invalid_audience');
      return { token: token({ sub: session.student_id, aud: body.audience, scope, agent_id: `agent:${session.id}`, session_id: session.id, task_id: task.id, act_chain: [`student:${session.student_id}`, NAME, `agent:${session.id}`] }), expires_in: config.tokenTtlSeconds };
    }
    throw fail(404, 'Not found', 'not_found');
  });

  return {
    publicServer, internalServer, endSession, reap, sweep,
    start() { running = true; pollResults(); sweeper = setInterval(() => sweep().catch(e => log(NAME, 'sweep_error', { message: e.message })), 15000); },
    async stop() { running = false; abort.abort(); clearInterval(sweeper); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ecsLauncher, localLauncher } = await import('./launcher.mjs');
  const pool = connect(); await migrate(pool);
  const launcher = process.env.LAUNCHER === 'ecs'
    ? await ecsLauncher({ cluster: required('ECS_CLUSTER'), taskDefinition: required('AGENT_TASK_DEFINITION'), subnets: required('AGENT_SUBNETS').split(','), securityGroups: required('AGENT_SECURITY_GROUPS').split(',') })
    : localLauncher();
  const emails = process.env.STUDENT_EMAILS ? new Set(process.env.STUDENT_EMAILS.toLowerCase().split(',').map(s => s.trim()).filter(Boolean)) : null;
  const gateway = createServerGateway({ pool, queue: sqs(), launcher, privateKey: required('STS_PRIVATE_KEY'), publicKey: required('STS_PUBLIC_KEY'), studentKey: process.env.STUDENT_API_KEY, studentKeySha256: process.env.STUDENT_API_KEY_SHA256, resultsQueueUrl: required('RESULTS_QUEUE_URL'), queuePrefix: process.env.QUEUE_PREFIX ?? 'tutor', allowedEmails: emails });
  await listen(gateway.publicServer, Number(process.env.PORT ?? 8080));
  await listen(gateway.internalServer, Number(process.env.INTERNAL_PORT ?? 8081));
  gateway.start();
  log(NAME, 'ready', { launcher: launcher.kind, version: process.env.APP_VERSION ?? 'dev' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await gateway.stop(); process.exit(0); });
}
