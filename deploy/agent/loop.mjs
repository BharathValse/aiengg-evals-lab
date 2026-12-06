// The agent's ReAct loop for one task: REASON (model) -> ACT (tool through the MCP gateway) -> OBSERVE
// (tool result back to the model), until the model answers or a budget runs out. Every limit is explicit:
// iterations, retries, a loop deadline and a per-tool timeout. A failed tool call is data for the model.
import { createHash } from 'node:crypto';
import { sentenceCount } from '../../tools/checks.mjs';   // the same counter the evals use

const sleep = ms => new Promise(r => setTimeout(r, ms));
const linksIn = answer => [...answer.replace(/```[\s\S]*?```|`[^`]*`/g, '').matchAll(/\[[^\]\n]+\]\((?:<([^>]+)>|([^\s)]+))\)/g)].map(m => m[1] ?? m[2]);
const MAX_SENTENCES = 20;
const SHORTEN = n => `Your answer has ${n} sentences; the limit is ${MAX_SENTENCES}, and every bullet, numbered step and heading counts as one. Rewrite it in at most 12 sentences. Keep the direct answer to the question and the Markdown links to the material, drop background the learner did not ask for, and offer to go deeper instead of covering everything.`;
const REVISE = 'Your answer has no link to the material you used. Rewrite it with at least one Markdown link, written as [title](url), to a resource from the tool results that supports it. Use only URLs from the tool results. If none of them supports the answer, say that plainly instead.';

export function createToolListCache(list) {
  let pending;
  return () => {
    if (!pending) pending = Promise.resolve().then(list).catch(error => { pending = undefined; throw error; });
    return pending;
  };
}


export async function runTask({ query, memory = [], prompt, llm, tools, config, version = 'dev', taskId, now = () => Date.now() }) {
  const started = now(), deadline = started + config.loopTimeoutSeconds * 1000;
  const overtime = () => now() > deadline;
  const timeout = () => Object.assign(new Error('Agent loop timed out'), { code: 'loop_timeout' });
  // Retries only for failures marked retryable (timeouts, 5xx). A refusal from a gateway is final.
  const withRetry = async work => {
    for (let attempt = 0; ; attempt++) {
      try { return await work(); }
      catch (e) { if (e.retryable !== true || attempt >= config.maxRetries || overtime()) throw e; await sleep(300 * 2 ** attempt); }
    }
  };

  const available = (await withRetry(() => tools.list())).tools;
  const byName = new Map(available.map(t => [t.name, t]));
  const toolSpecs = available.map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
  const input = [...memory, { role: 'user', content: query }];
  const context = new Map();                       // url -> retrieved resource, in the lab's evidence shape
  const toolResults = [], usage = { input_tokens: 0, output_tokens: 0 };
  let answer = null, model = null, iterations = 0, promptLeak = false;

  const think = async withTools => {
    if (overtime()) throw timeout();
    const response = await withRetry(() => llm({ instructions: prompt, input, ...(withTools ? { tools: toolSpecs } : {}) }));
    model = response.model ?? model; promptLeak ||= response.guard?.prompt_leak === true;
    usage.input_tokens += response.usage?.input_tokens ?? 0; usage.output_tokens += response.usage?.output_tokens ?? 0;
    return response;
  };

  while (answer === null && iterations < config.maxIterations) {
    iterations++;
    const response = await think(true);                                                      // REASON
    const calls = response.output.filter(o => o.type === 'function_call');
    if (!calls.length) { answer = response.text; break; }
    for (const c of calls) {
      input.push({ type: 'function_call', call_id: c.call_id, name: c.name, arguments: c.arguments });
      const tool = byName.get(c.name), t0 = now();
      let observation, status = 'ok';
      try {
        if (!tool) throw Object.assign(new Error(`Unknown tool ${c.name}`), { code: 'unknown_tool' });
        if (overtime()) throw timeout();
        let args; try { args = JSON.parse(c.arguments || '{}'); } catch { throw Object.assign(new Error('Tool arguments were not valid JSON'), { code: 'invalid_arguments' }); }
        const result = await withRetry(() => tools.call(tool.server, tool.tool, args));        // ACT
        observation = result.content;
        if (result.withheld) status = 'withheld';
        for (const r of Array.isArray(result.content?.results) ? result.content.results : []) {
          if (typeof r.url !== 'string' || context.has(r.url)) continue;
          let id = String(r.id ?? `R${context.size + 1}`);
          while ([...context.values()].some(x => x.id === id)) id = `${id}-${context.size + 1}`;
          context.set(r.url, { id, title: r.title, url: r.url, text: r.text, source_type: r.source_type, citation_allowed: r.citation_allowed === true, from_tool: tool.name, untrusted: result.untrusted === true });
        }
      } catch (e) {
        if (e.code === 'loop_timeout') throw e;
        status = 'error'; observation = { error: e.code ?? 'tool_failed', message: e.message };
      }
      toolResults.push({ tool: c.name, arguments: c.arguments, status, duration_ms: now() - t0, ...(status === 'error' ? { error: observation.error } : {}) });
      input.push({ type: 'function_call_output', call_id: c.call_id, output: JSON.stringify(observation) }); // OBSERVE
    }
  }
  // Out of iterations: one last turn without tools, so the learner still gets an answer from what was found.
  if (answer === null) answer = (await think(false)).text;

  // Citation guardrail: the answer must link to a resource the tools actually returned.
  const cited = text => [...context.values()].filter(c => c.citation_allowed && linksIn(text).includes(c.url));
  let citationGuard = context.size === 0 ? 'no_context' : cited(answer).length ? 'passed' : 'failed';
  if (citationGuard === 'failed' && !overtime()) {
    input.push({ role: 'assistant', content: answer }, { role: 'user', content: REVISE });
    const revised = (await think(false)).text;
    if (revised && cited(revised).length) { answer = revised; citationGuard = 'revised'; }
  }
  // Length guardrail: an answer over the limit gets one rewrite. The rewrite is kept only if it is within the
  // limit and keeps whatever citation the answer had, so shortening never costs a source.
  let lengthGuard = sentenceCount(answer) > MAX_SENTENCES ? 'failed' : 'passed';
  if (lengthGuard === 'failed' && !overtime()) {
    input.push({ role: 'assistant', content: answer }, { role: 'user', content: SHORTEN(sentenceCount(answer)) });
    const shorter = (await think(false)).text;
    if (shorter && sentenceCount(shorter) <= MAX_SENTENCES && (cited(shorter).length || !cited(answer).length)) { answer = shorter; lengthGuard = 'revised'; }
  }
  const known = new Set(context.keys());
  return {
    query, route: 'ai_tutor', answer,
    citations: cited(answer).map(c => ({ source_id: c.id, url: c.url })),
    retrieved_context: [...context.values()], tool_results: toolResults, claims: [], faithfulness_status: 'claim_extraction_required',
    storyflow_applicable: false, image_artifact: null, ttft_ms: null, total_latency_ms: now() - started, cost_usd: null,
    usage, model, agent_version: version, run_id: taskId, prompt_hash: createHash('sha256').update(prompt).digest('hex'), iterations,
    guard: { citation: citationGuard, length: lengthGuard, sentences: sentenceCount(answer), unapproved_links: linksIn(answer).filter(u => !known.has(u)), prompt_leak: promptLeak },
  };
}
