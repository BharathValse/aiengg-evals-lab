// One agent container = one session. It holds the conversation in memory, takes tasks from its own queue,
// and reaches the outside world only through the LLM gateway and the MCP gateway, with short-lived tokens
// it requests per task. It has no database address and no provider key.
import fs from 'node:fs';
import { limits, required, urls } from '../shared/config.mjs';
import { call, log } from '../shared/http.mjs';
import { receive, sendMessage, sqs } from '../shared/queue.mjs';
import { createToolListCache, runTask } from './loop.mjs';

const NAME = 'agent';
const config = limits(), where = urls();
const sessionId = required('SESSION_ID'), workload = required('WORKLOAD_TOKEN');
const sessionQueue = required('SESSION_QUEUE_URL'), resultsQueue = required('RESULTS_QUEUE_URL');
const prompt = fs.readFileSync(new URL('../../prompts/tutor-deployed.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const queue = sqs();
const internal = (path, body = {}) => call(`${where.serverInternal}${path}`, { token: workload, body, timeoutMs: 10000 });

let alive = true;
const stop = async reason => {
  if (!alive) return; alive = false;
  await internal('/internal/end', { reason }).catch(() => {});
  log(NAME, 'exit', { session: sessionId, reason });
  process.exit(0);
};
await internal('/internal/heartbeat');
const beat = setInterval(() => internal('/internal/heartbeat').catch(e => { if (e.status === 410 || e.status === 401) stop('session_closed'); }), config.heartbeatSeconds * 1000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop('signal'));
log(NAME, 'ready', { session: sessionId });

const memory = [];                                  // conversation context lives and dies with the container
let currentMcpToken;
const listTools = createToolListCache(() => call(`${where.mcpGateway}/v1/tools/list`, { token: currentMcpToken, body: {}, timeoutMs: config.toolTimeoutSeconds * 1000 }));
let lastWork = Date.now();
while (alive) {
  let messages = [];
  try { messages = await receive(queue, sessionQueue, { waitSeconds: 10, max: 1 }); }
  catch (e) { if (/NonExistentQueue|does not exist/i.test(`${e.name} ${e.message}`)) await stop('queue_removed'); await new Promise(r => setTimeout(r, 2000)); continue; }
  if (!messages.length) { if (Date.now() - lastWork > config.sessionIdleSeconds * 1000) await stop('idle'); continue; }
  for (const m of messages) {
    const task = m.body;
    if (!task?.task_id || task.session_id !== sessionId) { await m.done(); continue; }
    lastWork = Date.now();
    await sendMessage(queue, resultsQueue, { type: 'status', task_id: task.id ?? task.task_id, session_id: sessionId });
    let outcome;
    try {
      if (Date.parse(task.deadline_at) <= Date.now()) throw Object.assign(new Error('Task deadline passed before it started'), { code: 'loop_timeout' });
      // Per-hop tokens: one audience each, bound to this task, minutes to live.
      const sts = audience => internal('/internal/sts/token', { audience, task_id: task.task_id }).then(r => r.token);
      const [llmToken, mcpToken] = await Promise.all([sts('llm-gateway'), sts('mcp-gateway')]);
      currentMcpToken = mcpToken;
      const result = await runTask({
        query: task.query, memory, prompt, config, version: process.env.APP_VERSION ?? 'dev', taskId: task.task_id,
        llm: body => call(`${where.llmGateway}/v1/responses`, { token: llmToken, body, timeoutMs: (config.llmTimeoutSeconds * (config.maxRetries + 1) + 15) * 1000 }),
        tools: {
          list: listTools,
          call: (server, tool, args) => call(`${where.mcpGateway}/v1/tools/call`, { token: mcpToken, body: { server, tool, arguments: args }, timeoutMs: (config.toolTimeoutSeconds + 5) * 1000 }),
        },
      });
      memory.push({ role: 'user', content: task.query }, { role: 'assistant', content: result.answer });
      while (memory.length > 12) memory.shift();
      outcome = { status: 'succeeded', result: { ...result, session_id: sessionId } };
    } catch (e) {
      outcome = { status: e.code === 'loop_timeout' ? 'timed_out' : 'failed', error: `${e.code ?? 'error'}: ${e.message}`.slice(0, 300) };
      log(NAME, 'task_error', { task: task.task_id, error: outcome.error });
    }
    await sendMessage(queue, resultsQueue, { task_id: task.task_id, session_id: sessionId, ...outcome });
    await m.done();                                 // only after the result is on its way
    lastWork = Date.now();
  }
}
clearInterval(beat);
