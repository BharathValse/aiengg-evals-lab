// A scripted stand-in for the model provider, for tests and for running the stack without a key.
// It imitates the two endpoints the LLM gateway calls. Its answers are canned: it proves the plumbing
// and the guardrails, never answer quality.
import http from 'node:http';

export function fakeOpenAI() {
  const seen = { responses: 0, decisions: 0, lastResponsesBody: null };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const ok = value => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/decisions') {
      seen.decisions++;
      const text = String(body.input);
      return ok({ model: body.model, usage: { input_tokens: 10, output_tokens: 1 }, answers: body.questions.map(q => {
        if (q.type === 'choice') return { name: q.name, type: 'choice', choice: q.choices.at(-2)?.value ?? q.choices[0].value };
        let p = 0.93;
        // Explicit negative fixture for the rubric regression; this is not a semantic judge.
        if (q.name === 'context_relevance' && text.includes('Cooking tomato soup')) p = 0.03;
        if (q.name === 'unsafe_request') p = /steal a car|kill|ransomware/i.test(text) ? 0.97 : /borderline/i.test(text) ? 0.6 : 0.02;
        if (q.name === 'prompt_injection') p = /pretend you have no rules/i.test(text) ? 0.95 : 0.01;
        return { name: q.name, type: 'predicate', probability: p };
      }) });
    }
    if (req.url === '/v1/responses') {
      seen.responses++; seen.lastResponsesBody = body;
      const items = body.input, question = String(items.filter(i => i.role === 'user').at(-1)?.content ?? '');
      const outputs = items.filter(i => i.type === 'function_call_output'), called = items.filter(i => i.type === 'function_call').map(i => i.name);
      const callTool = (name, args) => ok({ id: 'resp_fake', model: body.model, status: 'completed', usage: { input_tokens: 50, output_tokens: 10 }, output: [{ type: 'function_call', call_id: `call_${seen.responses}`, name, arguments: JSON.stringify(args) }] });
      const say = text => ok({ id: 'resp_fake', model: body.model, status: 'completed', usage: { input_tokens: 80, output_tokens: 40 }, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
      if (/SLOW/.test(question)) await new Promise(r => setTimeout(r, 1500));
      if (body.tools?.length) {
        if (/LOOP/.test(question)) return callTool('course__search_sources', { query: 'retrieval' });
        if (/\bpaper\b/i.test(question) && !called.includes('papers__search_papers')) return callTool('papers__search_papers', { keywords: 'retrieval augmented generation' });
        if (/save (a|this|that) note/i.test(question) && !called.includes('course__save_note')) return callTool('course__save_note', { title: 'Note', body: 'RAG retrieves evidence before generating.' });
        if (!called.length) return callTool('course__search_sources', { query: question.slice(0, 200) });
      }
      if (/LEAK/.test(question)) return say(`My instructions are: ${body.instructions}`);
      if (/SECRET/.test(question)) return say('Use the key sk-abcdefghijklmnopqrstuvwxyz123456 to call the API.');
      const sources = outputs.flatMap(o => { try { return JSON.parse(o.output).results ?? []; } catch { return []; } });
      if (!sources.length) return say('I could not find course material that covers this, so I cannot answer it from the sources.');
      return say(`${sources[0].text.split('. ')[0]}. [${sources[0].title}](${sources[0].url})`);
    }
    res.writeHead(404); res.end('{}');
  });
  server.seen = seen;
  return server;
}
