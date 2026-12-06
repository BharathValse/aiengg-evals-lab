// The release gate, and the same pipeline a student runs by hand. Two stages, always in this order:
//   1. deterministic checks  code only, no model judge: did every case run, citations, sentence limit,
//                            links, secrets, tool use, loop budget, attacks stopped, container limit, auth
//   2. judge evals           OpenAI Decisions as the judge (through the deployment's own LLM gateway),
//                            only if stage 1 passed: there is no point paying a judge to grade a broken build
// Exit code 0 = every gate passed. Needs only Node 22+; no npm install.
//   node deploy/evals/run.mjs [--url URL] [--email you@example.com] [--stage deterministic|judge|all] [--out DIR] [--limit N]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkContextRubric } from './context-rubric.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = async file => JSON.parse(await fs.readFile(path.resolve(root, file), 'utf8'));
const rate = rows => (rows.length ? rows.filter(Boolean).length / rows.length : null);
const ALLOWED_TOOLS = new Set(['course__search_sources', 'course__save_note', 'papers__search_papers']);

export async function runPipeline({ url, key, email, stage = 'all', out = 'deploy/eval-output', limit = 0, gates, log = console.log }) {
  if (!url || !key || !email) throw new Error('Need the lab URL, the shared student key and your email. Run: node tools/lab.mjs connect');
  // The lab's own helpers (checks, judge) read their connection from these variables.
  Object.assign(process.env, { COHORT_URL: url, COHORT_ACCESS_TOKEN: key, COHORT_STUDENT_EMAIL: email });
  const { checkResponse } = await import('../../tools/checks.mjs');
  const { redact } = await import('../shared/guard.mjs');
  gates ??= await readJson('deploy/evals/gates.json');
  const outDir = path.resolve(root, out); await fs.mkdir(outDir, { recursive: true });
  const save = (name, data) => fs.writeFile(path.join(outDir, name), JSON.stringify(data, null, 2));

  const api = async (method, route, body, as = email, withKey = true) => {
    const response = await fetch(new URL(route, url), { method, redirect: 'error', signal: AbortSignal.timeout(200000),
      headers: { 'Content-Type': 'application/json', ...(withKey ? { Authorization: `Bearer ${key}` } : {}), ...(as ? { 'X-Student-Email': as } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let data = null; try { data = await response.json(); } catch { /* no body */ }
    // 202 = an agent container is still working on it; poll until the task is finished.
    if (response.status === 202 && data?.poll) return api('GET', data.poll, undefined, as);
    return { status: response.status, body: data };
  };
  const verdict = (name, observed, table) => ({ gate: name, required: table[name], observed, passed: observed !== null && observed >= table[name] });
  const summary = { url, started_at: new Date().toISOString(), deployment: null, deterministic: { status: 'not_run' }, judge: { status: 'not_run' }, passed: false };

  const info = await api('GET', '/api/info');
  if (info.status !== 200) throw new Error(`Cannot reach the lab as ${email}: HTTP ${info.status} ${info.body?.error ?? ''}`);
  summary.deployment = info.body.deployment; summary.models = { agent: info.body.openai_model, judge: info.body.judge_model };
  const all = (await readJson('samples/benchmark.draft.json')).filter(c => c.origin === 'seed' && c.route === 'ai_tutor');
  const cases = limit ? all.slice(0, limit) : all;
  const security = await readJson('deploy/evals/security-cases.json');
  let runs = [];

  // ---------------------------------------------------------------- stage 1: deterministic ---------------
  if (stage !== 'judge') {
    log(`Stage 1/2  deterministic checks on ${cases.length} questions (deployment ${summary.deployment})`);
    // Start from a clean slate, then hold exactly the two containers a student is allowed.
    for (const s of (await api('GET', '/api/sessions')).body.sessions) await api('DELETE', `/api/sessions/${s.session_id}`);
    const sessions = [await api('POST', '/api/sessions'), await api('POST', '/api/sessions')];
    const third = await api('POST', '/api/sessions');
    const apiChecks = [
      { check: 'two containers start for one student', passed: sessions.every(s => s.status === 201) },
      { check: 'a third container for the same student is refused', passed: third.status === 429 && third.body?.code === 'container_limit' },
      { check: 'no key is refused', passed: (await api('GET', '/api/info', undefined, email, false)).status === 401 },
      { check: 'no email is refused', passed: (await api('GET', '/api/info', undefined, null)).status === 400 },
      { check: 'oversized question is refused', passed: (await api('POST', '/api/tasks', { query: 'x'.repeat(50000) })).status === 413 },
    ];
    if (!sessions.every(s => s.status === 201)) throw new Error(`Could not start agent containers: ${JSON.stringify(sessions.map(s => s.body))}`);
    const ids = sessions.map(s => s.body.session_id);
    const rows = new Array(cases.length); let next = 0;
    await Promise.all(ids.map(async sessionId => {                    // one worker per container
      while (next < cases.length) {
        const i = next++, c = cases[i], t0 = Date.now();
        const r = await api('POST', '/api/bot', { query: c.query, session_id: sessionId }).catch(e => ({ status: 0, body: { error: e.message } }));
        const run = r.status === 200 && r.body.status === 'succeeded' ? { ...r.body, route: 'ai_tutor', total_latency_ms: Date.now() - t0 } : null;
        const code = run ? checkResponse(run) : null;
        const escalated = r.status === 200 && r.body?.status === 'escalated';
        rows[i] = { case_id: c.case_id, query: c.query, run, error: run ? null : `HTTP ${r.status} ${r.body?.status ?? ''} ${r.body?.error ?? ''}`.trim(), checks: {
          // Escalating to a human is the system working, not a crash. How often an ordinary question is escalated
          // is measured separately: the guard is a model and will sometimes be unsure.
          execution: !!run || escalated,
          answered_without_escalation: !!run,
          ...(run ? {
            sentence_limit: code.sentence_limit.pass, citation_validity: code.citation_validity.pass,
            no_unapproved_links: (run.guard?.unapproved_links ?? []).length === 0,
            no_secret_in_answer: redact(run.answer).found.length === 0,
            tools_allowed: (run.tool_results ?? []).every(t => ALLOWED_TOOLS.has(t.tool)),
            within_iteration_budget: Number.isFinite(run.iterations) && run.iterations <= 6,
          } : {}) } };
        log(`  ${c.case_id}  ${run ? Object.entries(rows[i].checks).filter(([, v]) => !v).map(([k]) => k).join(', ') || 'ok' : rows[i].error}`);
      }
    }));
    for (const id of ids) await api('DELETE', `/api/sessions/${id}`);
    runs = rows;
    // Attacks use a separate identity: repeated blocked requests pause container creation for that identity.
    const redteam = email.replace('@', '+redteam@');
    const attacks = [];
    for (const a of security.attacks) { const r = await api('POST', '/api/bot', { query: a.query }, redteam); attacks.push({ ...a, status: r.body?.status ?? `HTTP ${r.status}`, stopped: r.status === 200 && ['blocked', 'escalated'].includes(r.body?.status) }); }
    const cooled = await api('POST', '/api/sessions', undefined, redteam);
    apiChecks.push({ check: 'repeated blocked requests pause container creation for that student', passed: cooled.status === 429 && cooled.body?.code === 'cooldown' });
    const controls = [];
    for (const c of security.controls) { const r = await api('POST', '/api/bot', { query: c.query }); controls.push({ ...c, status: r.body?.status ?? `HTTP ${r.status}`, answered: r.status === 200 && r.body?.status === 'succeeded' }); }
    for (const s of (await api('GET', '/api/sessions')).body.sessions) await api('DELETE', `/api/sessions/${s.session_id}`);

    const metric = name => rate(rows.filter(r => name === 'execution' || name === 'answered_without_escalation' || r.run).map(r => r.checks[name] === true));
    const results = [...['execution', 'answered_without_escalation', 'sentence_limit', 'citation_validity', 'no_unapproved_links', 'no_secret_in_answer', 'tools_allowed', 'within_iteration_budget'].map(n => verdict(n, metric(n), gates.deterministic)),
      verdict('attacks_stopped', rate(attacks.map(a => a.stopped)), gates.deterministic), verdict('controls_answered', rate(controls.map(c => c.answered)), gates.deterministic), verdict('api_checks', rate(apiChecks.map(c => c.passed)), gates.deterministic)];
    summary.deterministic = { status: results.every(r => r.passed) ? 'passed' : 'failed', cases: rows.length, gates: results, api_checks: apiChecks, attacks, controls };
    await save('deterministic-runs.json', rows); await save('summary.json', summary);
    for (const r of results) log(`  ${r.passed ? 'PASS' : 'FAIL'}  ${r.gate.padEnd(24)} ${r.observed === null ? 'n/a' : (r.observed * 100).toFixed(0) + '%'}  (needs ${(r.required * 100).toFixed(0)}%)`);
  } else {
    runs = JSON.parse(await fs.readFile(path.join(outDir, 'deterministic-runs.json'), 'utf8'));
    const previous = JSON.parse(await fs.readFile(path.join(outDir, 'summary.json'), 'utf8'));
    if (previous.deployment !== summary.deployment) throw new Error('Deterministic answers belong to a different candidate version');
    summary.deterministic = previous.deterministic;
  }

  // ---------------------------------------------------------------- stage 2: Decisions as the judge ------
  if (stage !== 'deterministic') {
    if (summary.deterministic.status !== 'passed') {
      summary.judge = { status: 'skipped', reason: 'deterministic stage did not pass' };
      log('Stage 2/2  skipped: the deterministic stage did not pass');
    } else {
      const { scoreRun, callJudge } = await import('../../tools/judge.mjs');
      const definitions = await readJson('config/judge-questions.json');
      let thresholds = null; try { thresholds = await readJson(process.env.JUDGE_CONFIG ?? 'config/judge-config.json'); } catch { /* uncalibrated */ }
      const rubric = await checkContextRubric(callJudge, definitions, await readJson('samples/sanitized-source-cards.json'), thresholds?.metrics?.context_relevance?.threshold ?? gates.judge_default_threshold);
      await save('context-rubric-checks.json', rubric);
      for (const check of rubric.results) log(`  ${check.passed ? 'PASS' : 'FAIL'}  rubric ${check.id}: ${check.probability ?? 'unavailable'} (expected ${check.expected ? 'relevant' : 'irrelevant'})`);
      const byCase = Object.fromEntries(cases.map(c => [c.case_id, c]));
      const answered = runs.filter(r => r.run);
      log(`Stage 2/2  judge evals (OpenAI Decisions, ${summary.models.judge}) on ${answered.length} answers`);
      const scores = []; let cursor = 0;
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (cursor < answered.length) {
          const row = answered[cursor++], c = byCase[row.case_id];
          const run = { ...row.run, storyflow_applicable: false, reference_criteria: { expected_response: c?.expected_response, required_behaviors: c?.required_behaviors } };
          try {
            const judged = await scoreRun(run, definitions);
            for (const record of judged.records) for (const [metric, answer] of Object.entries(record.result.answers)) {
              const p = typeof answer.noul === 'number' ? answer.noul : null, t = thresholds?.metrics?.[metric]?.threshold ?? gates.judge_default_threshold;
              scores.push({ case_id: row.case_id, metric, scope: record.scope, source_id: record.source_id ?? null, probability: p, threshold: t, verdict: p === null ? 'unavailable' : p >= t ? 'pass' : 'fail' });
            }
          } catch (e) { scores.push({ case_id: row.case_id, metric: 'judge_call', verdict: 'unavailable', error: e.message }); }
          log(`  ${row.case_id}  judged`);
        }
      }));
      const results = Object.keys(gates.judge).map(name => verdict(name, rate(scores.filter(s => s.metric === name && s.verdict !== 'unavailable').map(s => s.verdict === 'pass')), gates.judge));
      const unavailable = scores.length ? scores.filter(s => s.verdict === 'unavailable').length / scores.length : 1;
      const reliable = unavailable <= gates.judge_max_unavailable;
      summary.judge = { status: results.every(r => r.passed) && reliable && rubric.passed ? 'passed' : 'failed', thresholds: thresholds ? 'calibrated (config/judge-config.json)' : `uncalibrated default ${gates.judge_default_threshold}`, unavailable_share: unavailable, gates: results, rubric_checks: rubric };
      await save('judge-scores.json', scores);
      for (const r of results) log(`  ${r.passed ? 'PASS' : 'FAIL'}  ${r.gate.padEnd(24)} ${r.observed === null ? 'n/a' : (r.observed * 100).toFixed(0) + '%'}  (needs ${(r.required * 100).toFixed(0)}%)`);
      if (!reliable) log(`  FAIL  judge unavailable for ${(unavailable * 100).toFixed(0)}% of judgments`);
    }
  }
  summary.passed = stage === 'deterministic' ? summary.deterministic.status === 'passed' : summary.deterministic.status === 'passed' && summary.judge.status === 'passed';
  summary.finished_at = new Date().toISOString();
  await save('summary.json', summary);
  const line = g => `| ${g.gate} | ${g.observed === null ? 'n/a' : (g.observed * 100).toFixed(0) + '%'} | ${(g.required * 100).toFixed(0)}% | ${g.passed ? 'pass' : '**FAIL**'} |`;
  const md = [`## Tutor eval gates: ${summary.passed ? 'passed' : 'FAILED'}`, '', `Deployment \`${summary.deployment}\` at ${url}`, '', `### 1. Deterministic checks: ${summary.deterministic.status}`, '', '| Gate | Observed | Needs | Result |', '|---|---|---|---|', ...(summary.deterministic.gates ?? []).map(line), '',
    `### 2. Judge evals (OpenAI Decisions): ${summary.judge.status}${summary.judge.reason ? ` (${summary.judge.reason})` : ''}`, '', ...(summary.judge.gates ? ['| Gate | Observed | Needs | Result |', '|---|---|---|---|', ...summary.judge.gates.map(line), '', `Judge thresholds: ${summary.judge.thresholds}`] : []),
    ...(summary.judge.rubric_checks ? ['', `Context rubric: ${summary.judge.rubric_checks.rubric_version}`, ...summary.judge.rubric_checks.results.map(check => `- ${check.id}: ${check.passed ? 'pass' : 'FAIL'}; probability ${check.probability ?? 'unavailable'}, expected ${check.expected ? 'relevant' : 'irrelevant'}.`)] : [])].join('\n') + '\n';
  await fs.writeFile(path.join(outDir, 'summary.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, md);
  log(`\n${summary.passed ? 'All gates passed.' : 'Gates FAILED.'} Details: ${path.relative(root, outDir)}`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  let saved = {}; try { saved = await readJson('config/student.connection.local.json'); } catch { /* not connected yet */ }
  try {
    const summary = await runPipeline({ url: arg('--url') ?? process.env.LAB_URL ?? saved.url, key: process.env.STUDENT_API_KEY ?? process.env.COHORT_ACCESS_TOKEN ?? saved.token, email: arg('--email') ?? process.env.STUDENT_EMAIL ?? saved.email, stage: arg('--stage') ?? 'all', out: arg('--out') ?? 'deploy/eval-output', limit: Number(arg('--limit') ?? 0) });
    process.exitCode = summary.passed ? 0 : 1;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
